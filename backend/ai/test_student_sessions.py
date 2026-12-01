import unittest
import numpy as np
from student_sessions import (
    StudentSessionRegistry,
    KEEPALIVE_INTERVAL_MS,
    SESSION_RETENTION_MS,
)


def make_frame(val=100, patch_val=None):
    frame = np.full((120, 160, 3), val, dtype=np.uint8)
    if patch_val is not None:
        frame[12:48, 16:52] = patch_val
    return frame


class StudentSessionRegistryTests(unittest.TestCase):
    def test_persists_student_session_across_face_id_churn_via_person_id(self):
        reg = StudentSessionRegistry()
        frame = make_frame(80)
        f1 = dict(id=10, personId=7, box=[0.1, 0.1, 0.2, 0.3], facePixels=40)
        reg.sync_faces(frame, [f1], 1000, dense=True)
        picked, skipped = reg.pick_ready(4, 1000, dense=True)
        self.assertEqual(len(picked), 1)
        self.assertEqual(skipped, [])
        student, job, thumb, box = picked[0]
        self.assertEqual(student.key, 'f:10')
        reg.complete(student, dict(valid=True, observedAt=1000, eyeAspectRatio=0.3, yawDeg=0, pitchDeg=0, mouthOpenRatio=0.01), thumb, box, 1000)

        # Face detector drops face 10 and re-detects the SAME student at the SAME seat as face 99 (same personId=7).
        f2 = dict(id=99, personId=7, box=[0.1, 0.1, 0.2, 0.3], facePixels=40)
        reg.sync_faces(frame, [f2], 1200, dense=True)
        by_face, by_person = reg.export_observations()
        self.assertIn(99, by_face)
        self.assertIn(7, by_person)
        self.assertEqual(by_face[99]['observedAt'], 1000)

    def test_never_contaminates_adjacent_visible_face_even_if_person_id_overlaps(self):
        reg = StudentSessionRegistry()
        frame = make_frame(90)
        f1 = dict(id=5, personId=42, box=[0.1, 0.1, 0.2, 0.3], facePixels=50)
        reg.sync_faces(frame, [f1], 1000, dense=True)
        picked, _ = reg.pick_ready(4, 1000, dense=True)
        student, _, thumb, box = picked[0]
        reg.complete(student, dict(valid=True, observedAt=1000, eyeAspectRatio=0.31, yawDeg=2, pitchDeg=1, mouthOpenRatio=0.09), thumb, box, 1000)

        # While face 5 is STILL visible, another nearby face 6 appears with overlapping personId=42:
        # face 6 MUST get its own clean StudentSession and NEVER inherit face 5's open mouth!
        f2 = dict(id=6, personId=42, box=[0.4, 0.1, 0.2, 0.3], facePixels=50)
        reg.sync_faces(frame, [f1, f2], 1200, dense=True)
        self.assertIn('f:5', reg.sessions)
        self.assertIn('f:6', reg.sessions)
        self.assertIsNone(reg.sessions['f:6'].last_observation)

    def test_motion_gated_priority_skips_stationary_and_prioritizes_active_or_moving(self):
        reg = StudentSessionRegistry()
        frame1 = make_frame(100, patch_val=100)
        faces = [
            dict(id=1, personId=1, box=[0.1, 0.1, 0.2, 0.3], facePixels=45),  # stationary focused
            dict(id=2, personId=2, box=[0.4, 0.1, 0.2, 0.3], facePixels=45),  # active cue (mouth open)
            dict(id=3, personId=3, box=[0.7, 0.1, 0.2, 0.3], facePixels=45),  # stationary, then moves
        ]
        reg.sync_faces(frame1, faces, 1000, dense=True)
        picked, _ = reg.pick_ready(10, 1000, dense=True)
        self.assertEqual(len(picked), 3)
        for student, _, thumb, box in picked:
            obs = dict(valid=True, observedAt=1000, eyeAspectRatio=0.3, yawDeg=0, pitchDeg=0,
                       mouthOpenRatio=0.09 if student.person_id == 2 else 0.01)
            reg.complete(student, obs, thumb, box, 1000)

        # At t=1200: student 1 is stationary (< keepalive), student 2 has active cue (Tier 0),
        # student 3 has pixel change in ROI (Tier 1).
        frame2 = make_frame(100, patch_val=100)
        frame2[12:48, 112:144] = 210  # change pixels inside student 3's box (x=0.7..0.9)
        reg.sync_faces(frame2, faces, 1200, dense=True)
        picked2, skipped2 = reg.pick_ready(10, 1200, dense=True)
        self.assertEqual([s.person_id for s, *_ in picked2], [2, 3])
        self.assertEqual(skipped2, [1])

        # Once keepalive interval elapses, stationary student 1 is refreshed cleanly.
        reg.sync_faces(frame1, [faces[0]], 1000 + KEEPALIVE_INTERVAL_MS, dense=True)
        picked3, skipped3 = reg.pick_ready(10, 1000 + KEEPALIVE_INTERVAL_MS, dense=True)
        self.assertEqual([s.person_id for s, *_ in picked3], [1])
        self.assertEqual(skipped3, [])

    def test_retains_brief_dropout_and_evicts_after_retention_window(self):
        reg = StudentSessionRegistry()
        frame = make_frame(60)
        f1 = dict(id=1, personId=11, box=[0.1, 0.1, 0.2, 0.3], facePixels=45)
        reg.sync_faces(frame, [f1], 1000, dense=True)
        reg.sync_faces(frame, [], 2000, dense=True)
        self.assertIn('f:1', reg.sessions)
        reg.sync_faces(frame, [], 1000 + SESSION_RETENTION_MS + 100, dense=True)
        self.assertNotIn('f:1', reg.sessions)


if __name__ == '__main__':
    unittest.main()
