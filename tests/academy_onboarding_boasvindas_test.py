"""Boas Vindas e Primeiros Passos entra como item 1 do Onboarding."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
VIDEO = ROOT / 'public' / 'academy' / 'media' / 'onb-boas-vindas.mp4'


class AcademyOnboardingBoasVindasTest(unittest.TestCase):
    def test_item_1_do_onboarding(self):
        start = INDEX.index('const ONB = [')
        end = INDEX.index('];', start)
        bloco = INDEX[start:end]
        self.assertTrue(bloco.index('onb-boas-vindas.mp4') < bloco.index('passo1-levinson.html'))
        self.assertIn('Boas Vindas e Primeiros Passos', bloco)

    def test_video_existe_e_cabe_no_github(self):
        self.assertTrue(VIDEO.is_file())
        size = VIDEO.stat().st_size
        self.assertGreater(size, 1_000_000)
        self.assertLess(size, 100 * 1024 * 1024)


if __name__ == '__main__':
    unittest.main()
