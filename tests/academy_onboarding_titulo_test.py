"""O vídeo de boas-vindas fica no Onboarding. O módulo 01 não repete o nome."""
import pathlib
import unittest

INDEX = (pathlib.Path(__file__).resolve().parents[1] / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')


class AcademyOnboardingTituloTest(unittest.TestCase):
    def test_sem_cartao_separado_e_titulo_so_onboarding(self):
        start = INDEX.index("addRow('row-start'")
        bloco = INDEX[start:INDEX.index('// Aulas', start)]
        self.assertNotIn("k:'boasvindas'", bloco)
        self.assertIn("n:'Onboarding do agente'", bloco)
        self.assertNotIn('Boas Vindas e Onboarding', bloco)
        self.assertIn('ONB.map', bloco)

    def test_video_e_o_item_1_do_onboarding(self):
        start = INDEX.index('const ONB = [')
        bloco = INDEX[start:INDEX.index('];', start)]
        self.assertLess(bloco.index('onb-boas-vindas.mp4'), bloco.index('passo1-levinson.html'))


if __name__ == '__main__':
    unittest.main()
