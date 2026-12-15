"""Still-photo masks can be verified without the GPU or a person's photo."""
import unittest
import numpy as np
from photo_fit import photo_mask

LABELS = {name: n for n, name in enumerate(
    'background face hair top dress skirt pants belt bag hat scarf glasses arms hands legs feet torso'.split())}


class PhotoTests(unittest.TestCase):
    def setUp(self):
        self.source = np.zeros((150, 100), dtype='uint8')
        self.source[10:32, 40:60] = LABELS['face']
        self.source[32:44, 46:54] = LABELS['torso']
        self.source[44:99, 30:70] = LABELS['top']
        self.source[41:45, 40:60] = LABELS['top']
        self.source[45:60, 15:30] = LABELS['top']
        self.source[60:95, 15:22] = LABELS['arms']
        self.source[95:103, 15:23] = LABELS['hands']
        self.source[99:140, 32:68] = LABELS['pants']

    def test_removed_collars_and_cuffs_are_covered(self):
        after = self.source.copy()
        after[41:45, 40:60] = LABELS['torso']
        after[55:60, 15:30] = LABELS['arms']
        after[37:45, 36:40] = LABELS['top']
        mask = np.asarray(photo_mask(self.source, after, 'tops', LABELS, True))
        self.assertEqual(mask[43, 49], 255)
        self.assertEqual(mask[57, 18], 255)
        self.assertGreater(mask[39, 38], 220)

    def test_shirt_cannot_paint_the_arm_gap_or_replace_the_trousers(self):
        after = self.source.copy()
        after[65:124, 23:48] = LABELS['top']
        after[98:110, 32:66] = LABELS['belt']
        mask = np.asarray(photo_mask(self.source, after, 'tops', LABELS, True))
        self.assertEqual(mask[81, 25], 0)
        self.assertEqual(mask[120, 41], 0)
        self.assertEqual(mask[103, 50], 0)
        self.assertEqual(mask[88, 40], 255)

    def test_faces_hands_and_hair_win_over_the_model(self):
        self.source[8:12, 41:60] = LABELS['hair']
        after = self.source.copy()
        after[5:140, 10:70] = LABELS['dress']
        mask = np.asarray(photo_mask(self.source, after, 'one-pieces', LABELS))
        self.assertEqual(mask[9, 45], 0)
        self.assertEqual(mask[21, 48], 0)
        self.assertEqual(mask[96, 21], 0)
        self.assertEqual(mask[126, 18], 255)

    def test_trousers_keep_the_original_shirt(self):
        after = self.source.copy()
        mask = np.asarray(photo_mask(self.source, after, 'bottoms', LABELS))
        self.assertEqual(mask[52, 46], 0)
        self.assertEqual(mask[126, 48], 255)

    def test_skin_transition_does_not_paint_over_the_original_face(self):
        after = self.source.copy()
        after[41:49, 45:52] = LABELS["torso"]
        mask = np.asarray(photo_mask(self.source, after, 'tops', LABELS, True))
        self.assertEqual(mask[31, 48], 0)
        self.assertGreater(mask[39, 48], mask[34, 48])
        self.assertEqual(mask[43, 48], 255)

    def test_a_long_sleeve_can_replace_a_short_sleeve_at_the_photo_edge(self):
        source = self.source.copy()
        source[99:, :] = LABELS['top']
        source[112:, :9] = LABELS['background']
        after = source.copy()
        after[112:, :9] = LABELS['top']
        mask = np.asarray(photo_mask(source, after, 'tops', LABELS))
        self.assertEqual(mask[140, 1], 255)

    def test_missing_and_misaligned_masks_do_not_return_a_false_fit(self):
        for invalid in [self.source.T, np.zeros_like(self.source)]:
            with self.assertRaises(ValueError):
                photo_mask(self.source, invalid, 'tops', LABELS)
