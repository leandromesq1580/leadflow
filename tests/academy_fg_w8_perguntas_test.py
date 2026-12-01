"""Roteiro do W-8 da F&G fica imediatamente antes do formulário."""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INDEX = ROOT / 'public' / 'academy' / 'index.html'
PAGE = ROOT / 'public' / 'academy' / 'docs' / 'fg-w8-perguntas.html'
W8 = '1W79kL_gKZP4ejgI7i7OyMjCJmbilVD9P'
DOC = 'docs/fg-w8-perguntas.html'
CAMPOS = [
    'Nome completo:',
    'Data de nascimento:',
    'Nacionalidade:',
    'CPF:',
    'SSN ou ITIN (caso possua):',
    'Endereço residencial nos EUA:',
    'Número do apartamento (se houver):',
    'Cidade:',
    'Estado:',
    'ZIP Code:',
    'Status imigratório atual:',
    'Data de entrada nos Estados Unidos:',
    'País de residência fiscal:',
    'Declara imposto de renda nos Estados Unidos?',
]


class FgW8PerguntasTest(unittest.TestCase):
    def test_roteiro_existe_e_traz_a_regra_e_as_perguntas(self):
        text = PAGE.read_text(encoding='utf-8')
        self.assertIn('mais de 1 ano', text)
        self.assertIn('passaporte', text.lower())
        self.assertIn('F&amp;G', text)
        self.assertRegex(text, r'pode fazer o seguro')
        self.assertIn('assinar', text.lower())
        for campo in CAMPOS:
            self.assertIn(campo, text)

    def test_roteiro_vem_antes_do_pdf_no_modulo_e_na_ficha(self):
        idx = INDEX.read_text(encoding='utf-8')
        forms = re.search(r"k:'forms'.*?\]\]\}", idx, re.S)
        self.assertIsNotNone(forms)
        assert forms is not None
        block = forms.group(0)
        self.assertLess(block.find(DOC), block.find(W8))
        self.assertIn(f"{{id:'{DOC}',t:'doc'", block)
        fg = re.search(r"\{n:'F&G'.*?\}", idx)
        self.assertIsNotNone(fg)
        assert fg is not None
        row = fg.group(0)
        self.assertLess(row.find(DOC), row.find(W8))
        self.assertIn(f"['O que perguntar antes do W-8','{DOC}','doc']", row)
        self.assertIn("...(c.f||[]).map(([n,id,t])=>({id,t:t||'pdf',n}))", idx)


if __name__ == '__main__':
    unittest.main()
