"""Módulo Formulários: 3 PDFs (guia Foresters MA, formulário oficial MA, questionário empresarial) abrem dentro do portal."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = (ROOT / 'public' / 'academy' / 'index.html').read_text(encoding='utf-8')
PDFS = ROOT / 'public' / 'academy' / 'docs' / 'pdf'
NOMES = ('foresters-guia-licenca-fraternal-ma', 'ma-fraternal-agent-license-application', 'questionario-empresarial-seguro-vida')


class AcademyFormulariosDocsTest(unittest.TestCase):
    def bloco(self):
        i = INDEX.index("{k:'forms'")
        return INDEX[i:INDEX.index('];', i)]

    def test_tres_pdfs_no_modulo_formularios_sem_remover_os_antigos(self):
        b = self.bloco()
        for n in NOMES:
            self.assertIn(f"docs/pdf/{n}.pdf", b)
        for antigo in ("1y8TDAl_Fokq6VD1a9Npi5iLz_X9NULua", "docs/fg-w8-perguntas.html", "1W79kL_gKZP4ejgI7i7OyMjCJmbilVD9P", "media/app-formularios-fg.mp4"):
            self.assertIn(antigo, b)

    def test_guia_vem_antes_do_formulario_oficial(self):
        b = self.bloco()
        self.assertLess(b.index(NOMES[0]), b.index(NOMES[1]))

    def test_pdf_abre_dentro_da_pagina(self):
        self.assertIn("isLocalPdf(l.id)&&l.inline", INDEX)
        self.assertEqual(self.bloco().count('inline:true'), 3)

    def test_arquivos_sao_pdfs_reais(self):
        for n in NOMES:
            f = PDFS / f'{n}.pdf'
            self.assertGreater(f.stat().st_size, 50_000)
            self.assertEqual(f.read_bytes()[:5], b'%PDF-')


if __name__ == '__main__':
    unittest.main()
