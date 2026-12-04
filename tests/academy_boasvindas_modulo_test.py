"""Boas Vindas vira cartão próprio e o módulo 01 muda de título."""
import pathlib
import unittest

INDEX = (pathlib.Path(__file__).resolve().parents[1] / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')


class AcademyBoasVindasModuloTest(unittest.TestCase):
    def _bloco(self):
        start = INDEX.index("addRow('row-start'")
        return INDEX[start:INDEX.index('// Aulas', start)]

    def test_cartao_de_boas_vindas_vem_antes_do_onboarding(self):
        bloco = self._bloco()
        self.assertIn("k:'boasvindas'", bloco)
        self.assertLess(bloco.index("k:'boasvindas'"), bloco.index("k:'onb'"))
        self.assertIn('onb-boas-vindas.mp4', bloco)

    def test_titulo_do_modulo_de_onboarding(self):
        bloco = self._bloco()
        self.assertIn("n:'Boas Vindas e Onboarding do agente'", bloco)
        self.assertNotIn("n:'Onboarding do agente'", bloco)


if __name__ == '__main__':
    unittest.main()
