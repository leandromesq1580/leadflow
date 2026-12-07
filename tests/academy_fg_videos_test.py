"""Troca dos dois vídeos da F&G em Aplicações."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
PORTAL = ROOT / 'public' / 'academy' / 'media' / 'fg-portal-cliente.mp4'


class AcademyFgVideosTest(unittest.TestCase):
    def test_aplicacao_aponta_para_o_video_novo(self):
        self.assertIn('17pvfqU7SJ24D5ruT_jjlw4XI7BQsPI2z', INDEX)
        self.assertNotIn('1MUfpXof1QkKhDivYOdu8mnOtvFnTZUFY', INDEX)
        line = next(l for l in INDEX.splitlines() if '17pvfqU7SJ24D5ruT_jjlw4XI7BQsPI2z' in l)
        self.assertIn('docs/pdf/fg-venda-por-video.pdf', line)

    def test_portal_usa_o_anexo(self):
        self.assertIn('media/fg-portal-cliente.mp4', INDEX)
        self.assertNotIn('1fphQ4sz7xsHOXJArvhUUUa9IJ94OIUN8', INDEX)
        self.assertIn('Como o cliente acessar o portal F&G', INDEX)
        self.assertTrue(PORTAL.is_file())
        self.assertEqual(PORTAL.stat().st_size, 7356166)


if __name__ == '__main__':
    unittest.main()
