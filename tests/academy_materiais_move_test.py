"""Underwriting e Solicitação saem de Aulas. O PDF da F&G fica sob a aplicação."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
PDF = ROOT / 'public' / 'academy' / 'docs' / 'pdf' / 'fg-venda-por-video.pdf'


class AcademyMateriaisMoveTest(unittest.TestCase):
    def test_formularios_sai_de_aplicacoes_e_fica_em_formularios(self):
        start = INDEX.index('tema:"Aplicações"')
        end = INDEX.index('];', start)
        self.assertNotIn('media/app-formularios-fg.mp4', INDEX[start:end])
        forms = INDEX.index("{k:'forms'")
        self.assertIn('media/app-formularios-fg.mp4', INDEX[forms:INDEX.index('];', forms)])

    def test_duas_estacoes_vao_para_materiais(self):
        self.assertIn("tipo:'Material', tema:'Underwriting'", INDEX)
        self.assertIn("tipo:'Material', tema:'Operacional'", INDEX)
        self.assertIn('MAT_VIDEOS', INDEX)
        self.assertIn("addRow('row-mat'", INDEX)

    def test_pdf_fica_sob_a_aplicacao_fg(self):
        line = next(l for l in INDEX.splitlines() if '1MUfpXof1QkKhDivYOdu8mnOtvFnTZUFY' in l)
        self.assertIn('docs/pdf/fg-venda-por-video.pdf', line)
        self.assertIn('F&G: regras da venda por vídeo', line)
        self.assertTrue(PDF.is_file())
        self.assertGreater(PDF.stat().st_size, 10_000)


if __name__ == '__main__':
    unittest.main()
