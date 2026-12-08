"""Módulo 03 Plano de Carreira: vídeo dentro do portal + mensagem; slides saem do módulo."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
MEDIA = ROOT / 'public' / 'academy' / 'media'


class AcademyCarreiraVideoTest(unittest.TestCase):
    def bloco(self):
        i = INDEX.index("{k:'carreira'")
        return INDEX[i:INDEX.index("\n", i)]

    def test_video_primeiro_com_mensagem_assinada(self):
        b = self.bloco()
        self.assertLess(b.index('media/plano-carreira.mp4'), b.index('docs/plano-carreira.html'))
        self.assertIn("msg:{p:[", b)
        self.assertIn("by:'Regiane e Leandro'", b)

    def test_slides_fora_do_modulo(self):
        self.assertNotIn('apresentacao-carreira.html', self.bloco())

    def test_sem_link_externo_e_sem_promessa_de_valor(self):
        b = self.bloco()
        self.assertNotIn('drive.google.com', b)
        self.assertNotIn('docs.google.com', b)
        msg = b[b.index('msg:{'):b.index("by:'Regiane")]
        self.assertNotIn('$', msg)
        self.assertNotIn('US', msg)

    def test_arquivos_existem(self):
        self.assertGreater((MEDIA / 'plano-carreira.mp4').stat().st_size, 1_000_000)
        self.assertTrue((MEDIA / 'plano-carreira.jpg').exists())


if __name__ == '__main__':
    unittest.main()
