"""Módulo CRM Lead4Pro: dois vídeos tocam dentro do portal, antes do guia em PDF/HTML."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
MEDIA = ROOT / 'public' / 'academy' / 'media'


class AcademyCrmVideosTest(unittest.TestCase):
    def bloco(self):
        start = INDEX.index("{k:'crm'")
        return INDEX[start:INDEX.index("{k:'seguias'", start)]

    def test_videos_antes_do_guia_e_na_ordem(self):
        b = self.bloco()
        self.assertLess(b.index('media/crm-introducao.mp4'), b.index('media/crm-funcoes-basicas.mp4'))
        self.assertLess(b.index('media/crm-funcoes-basicas.mp4'), b.index('docs/guia-crm.html'))
        self.assertIn("n:'Introdução ao CRM Lead4Pro'", b)
        self.assertIn("n:'Funções básicas do CRM'", b)

    def test_sem_link_externo(self):
        self.assertNotIn('docs.google.com/videos', self.bloco())
        self.assertNotIn('drive.google.com', self.bloco())

    def test_arquivos_existem_e_sao_distintos(self):
        for n in ('crm-introducao', 'crm-funcoes-basicas'):
            self.assertGreater((MEDIA / f'{n}.mp4').stat().st_size, 1_000_000)
            self.assertTrue((MEDIA / f'{n}.jpg').exists())
        self.assertNotEqual((MEDIA / 'crm-introducao.mp4').read_bytes()[:4096],
                            (MEDIA / 'crm-funcoes-basicas.mp4').read_bytes()[:4096])


if __name__ == '__main__':
    unittest.main()
