"""Boas Vindas é a primeira caixa e vira módulo 01. O vídeo do Onboarding continua no módulo seguinte."""
import pathlib
import unittest

INDEX = (pathlib.Path(__file__).resolve().parents[1] / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
VID = 'https://docs.google.com/videos/d/1JYhvpSwmgzbsW0iHnwl2PFe6RZ5JiPzp4EylSAAGg80/edit'


class AcademyInicioTest(unittest.TestCase):
    def bloco(self):
        start = INDEX.index("addRow('row-start'")
        return INDEX[start:INDEX.index('// Aulas', start)]

    def test_caixa_inicio_e_a_primeira(self):
        bloco = self.bloco()
        self.assertLess(bloco.index("k:'inicio'"), bloco.index("k:'onb'"))
        self.assertLess(bloco.index("k:'onb'"), bloco.index("k:'carreira'"))
        self.assertNotIn("lbl:", bloco)
        self.assertNotIn("k:'boasvindas'", bloco)

    def test_video_do_inicio_e_outro(self):
        bloco = self.bloco()
        self.assertIn(VID, bloco)
        onb = INDEX[INDEX.index('const ONB = ['):INDEX.index('];', INDEX.index('const ONB = ['))]
        self.assertNotIn(VID, onb)
        self.assertIn('media/onb-boas-vindas.mp4', onb)


if __name__ == '__main__':
    unittest.main()
