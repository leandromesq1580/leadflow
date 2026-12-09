"""Aula Whole Life na seção de Aulas."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')


class AcademyAulaWholeLifeTest(unittest.TestCase):
    def test_id_presente(self):
        self.assertIn('1iQUiM2QQEMK5MRI8V0_S4nbrlnpdUhhm', INDEX)

    def test_nome_presente(self):
        self.assertIn('Aula Whole Life', INDEX)

    def test_tema_whole_life(self):
        line = next(l for l in INDEX.splitlines() if '1iQUiM2QQEMK5MRI8V0_S4nbrlnpdUhhm' in l)
        self.assertIn("tema:'Whole Life'", line)

    def test_sem_tipo_aparece_em_aulas(self):
        # Items without 'tipo' appear in TREINOS (the Aulas row)
        line = next(l for l in INDEX.splitlines() if '1iQUiM2QQEMK5MRI8V0_S4nbrlnpdUhhm' in l)
        self.assertNotIn("tipo:", line)


if __name__ == '__main__':
    unittest.main()
