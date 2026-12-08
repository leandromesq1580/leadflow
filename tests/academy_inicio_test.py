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
        self.assertIn('media/boas-vindas.mp4', bloco)
        onb = INDEX[INDEX.index('const ONB = ['):INDEX.index('];', INDEX.index('const ONB = ['))]
        self.assertNotIn('media/boas-vindas.mp4', onb)
        self.assertIn('media/onb-boas-vindas.mp4', onb)

    def test_video_do_inicio_toca_dentro_do_portal(self):
        # sem link externo: o arquivo vai junto com a Academy e toca no <video> da página
        self.assertNotIn(VID, INDEX)
        self.assertNotIn('docs.google.com/videos', self.bloco())
        media = pathlib.Path(__file__).resolve().parents[1] / 'public' / 'academy' / 'media'
        self.assertGreater((media / 'boas-vindas.mp4').stat().st_size, 1_000_000)
        self.assertTrue((media / 'boas-vindas.jpg').exists())
        self.assertNotEqual((media / 'boas-vindas.mp4').read_bytes()[:4096], (media / 'onb-boas-vindas.mp4').read_bytes()[:4096])

    def test_mensagem_abaixo_do_video_assinada_por_regiane_e_leandro(self):
        bloco = self.bloco()
        inicio = bloco[bloco.index("k:'inicio'"):bloco.index("k:'onb'")]
        self.assertIn("msg:{p:[", inicio)
        self.assertIn("by:'Regiane e Leandro'", inicio)
        self.assertIn('class=\"lmsg\"', INDEX)
        # a mensagem aparece depois do player e é só do módulo 01
        self.assertLess(INDEX.index('class=\"player'), INDEX.index('class=\"lmsg\"'))
        self.assertEqual(inicio.count("by:'Regiane e Leandro'"), 1)


if __name__ == '__main__':
    unittest.main()
