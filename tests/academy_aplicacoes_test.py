"""Quinta opção da fileira de cotações é Aplicações, sem vídeo com dado de cliente."""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = ROOT / 'public' / 'academy' / 'index.html'
VIDEO = ROOT / 'public' / 'academy' / 'media' / 'app-formularios-fg.mp4'


class AcademyAplicacoesTest(unittest.TestCase):
    def test_quinta_opcao_e_aplicacoes_com_o_video_seguro(self):
        text = INDEX.read_text(encoding='utf-8')
        self.assertIn("addRow('row-cot','Cotações e aplicações'", text)
        self.assertIn('tema:"Aplicações"', text)
        self.assertIn("n:t==='Aplicações'?'Aplicações':'Cotação '+t", text)
        self.assertIn('media/app-formularios-fg.mp4', text)
        self.assertTrue(VIDEO.is_file())
        self.assertGreater(VIDEO.stat().st_size, 1_000_000)
        temas = re.findall(r"tipo:'Cotação', tema:\"([^\"]+)\"", text)
        self.assertEqual(temas[-1], 'Aplicações')
        self.assertEqual(len(set(temas)), 5)

    def test_videos_ficticios_autorizados_entram(self):
        text = INDEX.read_text(encoding='utf-8')
        self.assertIn('1L-fZWv37k3_BlsTOK526obR3cPFVjsunOa-eQ2LLBiQ', text)
        self.assertIn('Cotação Term — Corebridge', text)
        for vid in (
            '17pvfqU7SJ24D5ruT_jjlw4XI7BQsPI2z',
            '19KR-Rm4S7QGQmlbpn5epoOcc15asZwjD',
            '1pioiVJrtJFbCHfn4P5pfQURQzrLPS3TH',
            '1hcKI89O45H0-aUloK9WgT7VgQpS6oY7OvhXlCuhjsIk',
            '1aGBOqat7upHTASqDHQZswNKg64k13L4cZPianJVsoeY',
        ):
            self.assertIn(vid, text)
        self.assertIn('media/app-formularios-fg.mp4', text)

    def test_fg_novo_substitui_o_antigo_e_acompanhar_apolices_saiu(self):
        text = INDEX.read_text(encoding='utf-8')
        for velho in ('1MUfpXof1QkKhDivYOdu8mnOtvFnTZUFY', '1fphQ4sz7xsHOXJArvhUUUa9IJ94OIUN8'):
            self.assertNotIn(velho, text)
        self.assertNotIn('Como acompanhar apólices no portal F&G', text)
        self.assertEqual(text.count('tema:"Aplicações"'), 5)
        self.assertIn('docs/pdf/fg-venda-por-video.pdf', text)


if __name__ == '__main__':
    unittest.main()
