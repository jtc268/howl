import unittest
import pronounce_learn as p


class LearnTest(unittest.TestCase):
    def test_readings(self):
        self.assertEqual(p.readings("fifty ninety"), {"5090"})
        self.assertEqual(p.readings("forty-two hundred"), {"4200"})
        self.assertIn("300", p.readings("three hundred"))
        self.assertEqual(p.readings("one five five"), {"155"})
        self.assertEqual(p.cardinal_words(5090), "five thousand ninety")

    def test_mine_from_dictation(self):
        texts = ["the Linux 5090 is up"] * 3 + ["my Linux fifty ninety is down", "rent the Linux fifty-ninety"] + \
                ["flash the kt88 board"] * 3 + ["the k t eighty eight board", "use K T eighty-eight please"] + \
                ["I paid 2500 for it"] * 3 + ["twenty five hundred", "it was twenty-five hundred"]
        got = {c["token"]: c for c in p.mine(texts)}
        self.assertEqual(got["5090"]["target"], "fifty ninety")
        self.assertEqual(got["kt88"]["target"], "k t eighty eight")
        self.assertIn("K T eighty-eight", got["kt88"]["candidates"])
        self.assertNotIn("2500", got)  # spoken form never shares context with the token

    def test_score(self):
        self.assertEqual(p.score("Okay, fifty ninety is ready.", "fifty ninety", "5090"), 1.0)
        self.assertEqual(p.score("Okay, 5090 is ready.", "fifty ninety", "5090"), 0.5)
        self.assertEqual(p.score("Okay, GB300 is ready.", "g b three hundred", "GB300"), 1.0)
        self.assertEqual(p.score("Okay, five thousand ninety.", "fifty ninety", "5090"), 0.0)


if __name__ == "__main__":
    unittest.main()
