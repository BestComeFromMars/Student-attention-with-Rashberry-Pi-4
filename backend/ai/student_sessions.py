"""Per-student isolated analysis sessions and motion-gated priority scheduling.

Instead of processing every face in a crowded classroom identically in one
shared batch, each student (anchored by persistent ByteTrack personId when
available, or face geometryId as fallback) owns an isolated StudentSession:
  - Latest-only input mailbox (maxsize=1, never queues stale frames)
  - Fast 24x24 grayscale face-ROI motion gate (<0.03 ms/student)
  - Persistent observation & profile-ROI cache surviving brief face dropouts
  - 3-tier priority scheduling (URGENT active cues -> MOTION -> KEEPALIVE)
"""
import cv2
import numpy as np


THUMB_SIZE = 24
MOTION_MAD_THRESHOLD = 5.0
BOX_SHIFT_RATIO = 0.18
MOTION_MIN_INTERVAL_MS = 180
KEEPALIVE_INTERVAL_MS = 1500
SESSION_RETENTION_MS = 2500


def student_key_for(face):
    return f"f:{face['id']}"


def extract_face_thumb(frame, box):
    """Extract a tiny 24x24 grayscale thumbnail for O(1) motion comparison."""
    if frame is None or not hasattr(frame, 'shape') or len(frame.shape) < 2:
        return None
    height, width = frame.shape[:2]
    if height < 2 or width < 2:
        return None
    x, y, w, h = box
    x0 = max(0, min(width - 1, int(x * width)))
    y0 = max(0, min(height - 1, int(y * height)))
    x1 = max(x0 + 1, min(width, int((x + w) * width)))
    y1 = max(y0 + 1, min(height, int((y + h) * height)))
    crop = frame[y0:y1, x0:x1]
    if crop.size == 0:
        return None
    if crop.ndim == 3:
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    else:
        gray = crop
    return cv2.resize(gray, (THUMB_SIZE, THUMB_SIZE), interpolation=cv2.INTER_AREA)


def compute_motion_score(prev_thumb, curr_thumb):
    if prev_thumb is None or curr_thumb is None:
        return 99.0
    if prev_thumb.shape != curr_thumb.shape:
        return 99.0
    return float(np.mean(np.abs(curr_thumb.astype(np.int16) - prev_thumb.astype(np.int16))))


def box_shifted(prev_box, curr_box):
    if prev_box is None or curr_box is None:
        return True
    px, py, pw, ph = prev_box
    cx, cy, cw, ch = curr_box
    ref = max(0.01, min(pw, cw))
    if abs((cx + cw / 2.0) - (px + pw / 2.0)) >= BOX_SHIFT_RATIO * ref:
        return True
    if abs((cy + ch / 2.0) - (py + ph / 2.0)) >= BOX_SHIFT_RATIO * ref:
        return True
    if abs(cw - pw) >= 0.22 * ref or abs(ch - ph) >= 0.22 * max(0.01, min(ph, ch)):
        return True
    return False


def has_active_behavior_cue(obs):
    """True when the student shows any potential warning cue and needs fast sampling."""
    if not isinstance(obs, dict):
        return False
    if not obs.get('valid') and not obs.get('headPoseValid'):
        # Only fast-retry larger faces; tiny distant back-row faces shouldn't starve the pool.
        return float(obs.get('facePixels') or 0) >= 28.0
    mouth = obs.get('mouthOpenRatio')
    if isinstance(mouth, (int, float)) and mouth >= 0.055:
        return True
    jaw = obs.get('jawOpen')
    if isinstance(jaw, (int, float)) and jaw >= 0.12:
        return True
    left_blink = obs.get('eyeBlinkLeft')
    right_blink = obs.get('eyeBlinkRight')
    if isinstance(left_blink, (int, float)) and isinstance(right_blink, (int, float)):
        if (left_blink + right_blink) * 0.5 >= 0.45:
            return True
    ear = obs.get('eyeAspectRatio')
    if obs.get('valid') and isinstance(ear, (int, float)) and 0.0 < ear <= 0.20:
        return True
    yaw_deg = obs.get('yawDeg')
    if isinstance(yaw_deg, (int, float)) and abs(yaw_deg) >= 24.0:
        return True
    yaw_off = obs.get('yawOffset')
    if isinstance(yaw_off, (int, float)) and abs(yaw_off) >= 0.32:
        return True
    pitch = obs.get('pitchDeg')
    if isinstance(pitch, (int, float)) and pitch >= 17.0:
        return True
    smile_l = obs.get('mouthSmileLeft')
    smile_r = obs.get('mouthSmileRight')
    if isinstance(smile_l, (int, float)) and isinstance(smile_r, (int, float)):
        if max(smile_l, smile_r) >= 0.35:
            return True
    return False


class StudentSession:
    """Isolated per-student runtime session owning mailbox, motion state, and cache."""

    __slots__ = (
        'key', 'person_id', 'face_id', 'pending_job', 'pending_thumb', 'pending_box',
        'busy', 'last_analyzed_at', 'last_seen_at', 'last_observation',
        'profile_roi', 'last_thumb', 'last_box', 'motion_score', 'box_moved',
        'active_cue', 'skipped_count', 'analyzed_count',
    )

    def __init__(self, key, person_id=None, face_id=None):
        self.key = key
        self.person_id = person_id
        self.face_id = face_id
        self.pending_job = None
        self.pending_thumb = None
        self.pending_box = None
        self.busy = False
        self.last_analyzed_at = 0
        self.last_seen_at = 0
        self.last_observation = None
        self.profile_roi = None
        self.last_thumb = None
        self.last_box = None
        self.motion_score = 99.0
        self.box_moved = True
        self.active_cue = True
        self.skipped_count = 0
        self.analyzed_count = 0

    def enqueue(self, frame, face, at, dense=False):
        self.face_id = face['id']
        if face.get('personId') is not None:
            self.person_id = face['personId']
        self.last_seen_at = at
        box = tuple(face['box'])
        self.pending_box = box
        if dense:
            thumb = extract_face_thumb(frame, box)
            self.pending_thumb = thumb
            self.motion_score = compute_motion_score(self.last_thumb, thumb)
            self.box_moved = box_shifted(self.last_box, box)
        else:
            self.pending_thumb = None
            self.motion_score = 99.0
            self.box_moved = True
        self.pending_job = (frame, face, at)

    def priority_for(self, at, dense=False):
        """Return (tier, last_analyzed_at) if due to run, or None to skip stationary face."""
        if self.pending_job is None or self.busy:
            return None
        if not dense:
            return (0 if self.active_cue else 1, self.last_analyzed_at)
        if self.last_analyzed_at <= 0 or self.last_observation is None:
            return (0, 0)
        elapsed = max(0, at - self.last_analyzed_at)
        if self.active_cue:
            return (0, self.last_analyzed_at)
        if (self.motion_score >= MOTION_MAD_THRESHOLD or self.box_moved) and elapsed >= MOTION_MIN_INTERVAL_MS:
            return (1, self.last_analyzed_at)
        if elapsed >= KEEPALIVE_INTERVAL_MS:
            return (2, self.last_analyzed_at)
        return None


class StudentSessionRegistry:
    """Manages isolated StudentSession instances for one classroom observation session."""

    def __init__(self):
        self.sessions = {}
        self.face_to_key = {}
        self.total_skipped = 0
        self.total_analyzed = 0

    def _migrate(self, old_key, new_key, person_id, face_id):
        existing = self.sessions.pop(old_key, None)
        if existing is None:
            return None
        target = self.sessions.get(new_key)
        if target is None:
            existing.key = new_key
            existing.person_id = person_id
            existing.face_id = face_id
            self.sessions[new_key] = existing
            return existing
        # Merge only if target has no observation yet.
        if target.last_observation is None and existing.last_observation is not None:
            target.last_observation = existing.last_observation
            target.last_analyzed_at = existing.last_analyzed_at
            target.last_thumb = existing.last_thumb
            target.last_box = existing.last_box
            target.active_cue = existing.active_cue
        if target.profile_roi is None and existing.profile_roi is not None:
            target.profile_roi = existing.profile_roi
        target.face_id = face_id
        return target

    def sync_faces(self, frame, faces, at, dense=False):
        alive_face_ids = {face['id'] for face in faces}
        active_keys = set()
        self.face_to_key = {}
        for face in faces:
            face_id = face['id']
            person_id = face.get('personId')
            key = f'f:{face_id}'
            student = self.sessions.get(key)
            if student is None and person_id is not None:
                # Inherit from a recently dropped face session ONLY if that old
                # face is no longer visible, belonged to the exact same verified
                # personId, and sits at the same seat (prevents neighbor swaps!).
                curr_box = tuple(face['box'])
                donor_key = None
                for old_key, old_sess in self.sessions.items():
                    if (
                        old_sess.face_id not in alive_face_ids
                        and old_sess.person_id == person_id
                        and not old_sess.busy
                        and old_sess.last_box is not None
                        and not box_shifted(old_sess.last_box, curr_box)
                    ):
                        donor_key = old_key
                        break
                if donor_key is not None:
                    student = self._migrate(donor_key, key, person_id, face_id)
            if student is None:
                student = StudentSession(key, person_id=person_id, face_id=face_id)
                self.sessions[key] = student
            student.enqueue(frame, face, at, dense=dense)
            active_keys.add(key)
            self.face_to_key[face_id] = key

        # Retain briefly unseen sessions (<= SESSION_RETENTION_MS) so brief face
        # dropouts never wipe per-student caches; evict departed students cleanly.
        for key in list(self.sessions):
            student = self.sessions[key]
            if key not in active_keys:
                student.pending_job = None
                if not student.busy and at - student.last_seen_at > SESSION_RETENTION_MS:
                    self.sessions.pop(key, None)
        return active_keys

    def pick_ready(self, max_count, at, dense=False):
        """Select up to max_count highest-priority ready StudentSessions for the worker pool."""
        if max_count <= 0:
            return [], []
        candidates = []
        skipped_face_ids = []
        for student in self.sessions.values():
            if student.pending_job is None or student.busy:
                continue
            prio = student.priority_for(at, dense=dense)
            if prio is None:
                # Stationary focused face with fresh cache: skip FaceLandmarker!
                student.pending_job = None
                student.skipped_count += 1
                self.total_skipped += 1
                if student.face_id is not None:
                    skipped_face_ids.append(student.face_id)
                continue
            candidates.append((prio[0], prio[1], student))
        candidates.sort(key=lambda item: (item[0], item[1]))
        picked = []
        for _, _, student in candidates[:max_count]:
            job = student.pending_job
            thumb = student.pending_thumb
            box = student.pending_box
            student.pending_job = None
            student.busy = True
            picked.append((student, job, thumb, box))
        return picked, skipped_face_ids

    def complete(self, student, measurement, thumb, box, at):
        student.busy = False
        student.analyzed_count += 1
        self.total_analyzed += 1
        if measurement is not None:
            existing = student.last_observation
            if not (
                not measurement.get('valid') and not measurement.get('headPoseValid')
                and existing and (existing.get('valid') or existing.get('headPoseValid'))
                and 0 <= at - existing.get('observedAt', 0) <= 350
            ):
                student.last_observation = dict(measurement)
        student.last_analyzed_at = max(student.last_analyzed_at, at)
        if thumb is not None:
            student.last_thumb = thumb
        if box is not None:
            student.last_box = box
        student.active_cue = has_active_behavior_cue(student.last_observation)
        return student.last_observation

    def fail(self, student):
        student.busy = False

    def export_observations(self):
        by_face = {}
        by_person = {}
        for student in self.sessions.values():
            obs = student.last_observation
            if obs is None:
                continue
            copy_obs = dict(obs)
            if student.person_id is not None:
                copy_obs.setdefault('personId', student.person_id)
                by_person[student.person_id] = copy_obs
            if student.face_id is not None:
                by_face[student.face_id] = copy_obs
        return by_face, by_person

    def stats(self):
        return {
            'studentSessions': len(self.sessions),
            'studentAnalyzed': self.total_analyzed,
            'studentSkipped': self.total_skipped,
        }
