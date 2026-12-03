"""Guia das Seguradoras sai de Comece por aqui e entra em Materiais de apoio."""
import pathlib
import unittest

INDEX = (pathlib.Path(__file__).resolve().parents[1] / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')


class AcademyGuiaMateriaisTest(unittest.TestCase):
    def test_guia_sai_de_comece_por_aqui(self):
        start = INDEX.index("addRow('row-start'")
        end = INDEX.index('// Aulas', start)
        bloco = INDEX[start:end]
        self.assertNotIn("m.k==='seguias'", bloco)
        self.assertNotIn('Guia das Seguradoras', bloco)

    def test_guia_entra_em_materiais(self):
        start = INDEX.index("addRow('row-mat'")
        end = INDEX.index('// Seguradoras', start)
        bloco = INDEX[start:end]
        self.assertNotIn("'seguias'", bloco.split('filter')[1].split(')')[0])
        self.assertIn("seguias:'bank'", INDEX)


if __name__ == '__main__':
    unittest.main()
