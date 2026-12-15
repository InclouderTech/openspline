"""CPU checks for the two compact masks returned to a live top fitting."""
import unittest

import numpy as np

from fitted import coverage_runs


class LiveMasks(unittest.TestCase):
    def test_both_edges_and_removed_cloth(self):
        before = np.array([[0, 3, 3, 0], [4, 0, 0, 0]])
        after = np.array([[3, 3, 1, 0], [0, 4, 4, 3]])
        self.assertEqual(coverage_runs(before, after, [3, 4]), dict(
            width=4, height=2, fabric=[0, 2, 5, 8], replaced=[2, 3, 4, 5]))

    def test_newly_uncovered_arm_preserves_moving_skin_and_hands(self):
        before = np.array([[3, 12, 0, 0, 0, 3]])
        after = np.array([[3, 12, 12, 13, 1, 12]])
        mask = coverage_runs(before, after, [3], arms=12, background=0)
        self.assertEqual(mask['replaced'], [2, 3, 5, 6])

    def test_invalid_or_missing_garment(self):
        blank = np.zeros((12, 16))
        self.assertIsNone(coverage_runs(blank, blank.T, [3]))
        self.assertIsNone(coverage_runs(blank, blank, [3]))
        self.assertIsNone(coverage_runs(blank.ravel(), blank.ravel(), [3]))

    def test_suppress_generated_cloth_in_the_gap_between_arm_and_body(self):
        before = np.zeros((16, 24), dtype=np.uint8)
        before[:, 5:12] = 3
        before[:, 20:] = 12
        after = before.copy()
        after[:, 12:20] = 3
        mask = coverage_runs(before, after, [3], arms=12, background=0)
        self.assertEqual(mask["fabric"][-4:], [341, 350, 365, 374])
        self.assertFalse(mask["replaced"])

    def test_high_collar_survives_while_false_sleeve_is_trimmed(self):
        before = np.zeros((60, 36), dtype=np.uint8)
        before[15:45, 9:26] = 3
        before[22:, 32:] = 12
        after = before.copy()
        after[9:15, 12:23] = 3
        after[22:, 26:] = 3
        mask = coverage_runs(before, after, [3], arms=12, background=0, short=True)
        self.assertEqual(mask["fabric"][:2], [9 * 36 + 12, 9 * 36 + 23])
        self.assertLessEqual(mask["fabric"][-1], 51 * 36)
