"""O vídeo de formulários da F&G entra em Materiais de apoio > Formulários."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')


class AcademyFormVideoTest(unittest.TestCase):
    def test_video_no_modulo_formularios(self):
        start = INDEX.index("{k:'forms'")
        end = INDEX.index('];', start)
        forms = INDEX[start:end]
        self.assertIn("media/app-formularios-fg.mp4", forms)
        self.assertIn("t:'video'", forms)
        self.assertLess(
            forms.index('media/app-formularios-fg.mp4'),
            forms.index('DocuSign NLG'),
        )


if __name__ == '__main__':
    unittest.main()
