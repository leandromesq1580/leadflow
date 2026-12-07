"""Início fica antes do módulo 01 e não usa a palavra Módulo."""
import pathlib
import unittest

INDEX = (pathlib.Path(__file__).resolve().parents[1] / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
VID = 'https://docs.google.com/videos/d/1JYhvpSwmgzbsW0iHnwl2PFe6RZ5JiPzp4EylSAAGg80/edit'


class AcademyInicioTest(unittest.TestCase):
    def bloco(self):
        start = INDEX.index("addRow('row-start'")
        return INDEX[start:INDEX.index('// Aulas', start)]

    def test_caixa_inicio_antes_do_modulo_1(self):
        bloco = self.bloco()
        self.assertLess(bloco.index("k:'inicio'"), bloco.index("k:'onb'"))
        self.assertLess(bloco.index("lbl:'Início'"), bloco.index("lbl:'Módulo 01'"))
        self.assertIn("lbl:'Módulo 02'", bloco)
        self.assertIn("lbl:'Módulo 03'", bloco)
        self.assertNotIn("k:'boasvindas'", bloco)

    def test_video_do_inicio_e_outro(self):
        bloco = self.bloco()
        self.assertIn(VID, bloco)
        onb = INDEX[INDEX.index('const ONB = ['):INDEX.index('];', INDEX.index('const ONB = ['))]
        self.assertNotIn(VID, onb)
        self.assertIn('media/onb-boas-vindas.mp4', onb)


if __name__ == '__main__':
    unittest.main()
