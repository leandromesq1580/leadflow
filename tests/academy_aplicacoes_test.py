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

    def test_nao_publica_os_videos_com_dado_de_cliente(self):
        text = INDEX.read_text(encoding='utf-8')
        for blocked in (
            '1MUfpXof1QkKhDivYOdu8mnOtvFnTZUFY',
            '1fphQ4sz7xsHOXJArvhUUUa9IJ94OIUN8',
            'aplicacao-fg.mp4',
            'apolices-fg.mp4',
        ):
            self.assertNotIn(blocked, text)


if __name__ == '__main__':
    unittest.main()
