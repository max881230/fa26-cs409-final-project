import unittest

from server.discovery import rank_listings


class ListingRankingTests(unittest.TestCase):
    def test_total_matches_rank_ahead_of_an_individual_priority(self):
        base = {
            "company": "Example", "role": "Software Engineer", "type": "Intern",
            "location": "Austin, TX", "workArrangement": "Remote",
        }
        listings = [
            {**base, "id": "none"},
            {**base, "id": "level-only", "type": "New Grad"},
            {**base, "id": "place-and-arrangement", "location": "San Francisco, CA", "workArrangement": "Hybrid"},
            {**base, "id": "perfect", "type": "New Grad", "location": "Oakland · San Francisco, CA",
             "workArrangement": "Hybrid"},
            {**base, "id": "level-and-place", "type": "New Grad", "location": "San Francisco, CA"},
        ]
        ranked = rank_listings(listings, {
            "careerLevel": "New Grad", "location": "  SAN FRAN  ", "workArrangement": "Hybrid",
        })
        self.assertEqual([(job["id"], job["preferenceMatch"]) for job in ranked], [
            ("perfect", "perfect"),
            ("level-and-place", "great"),
            ("place-and-arrangement", "great"),
            ("level-only", "good"),
            ("none", "none"),
        ])
        self.assertNotIn("preferenceMatch", listings[0])

    def test_only_saved_preferences_count(self):
        listing = {
            "id": "a", "company": "Example", "role": "Software Engineer", "type": "New Grad",
            "location": "Chicago, IL", "workArrangement": "Unspecified",
        }
        for preferences, expected in [
            ({}, None),
            ({"careerLevel": "New Grad", "location": " ", "workArrangement": ""}, "perfect"),
            ({"careerLevel": "Intern"}, "none"),
            ({"careerLevel": "New Grad", "workArrangement": "Hybrid"}, "great"),
        ]:
            with self.subTest(preferences=preferences):
                self.assertEqual(rank_listings([listing], preferences)[0]["preferenceMatch"], expected)
