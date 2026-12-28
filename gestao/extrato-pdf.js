/* Leitura de extrato bancário em PDF (tudo no navegador: o arquivo não sai do aparelho).
   ExtratoPDF.ler(arquivo, senha)  -> { linhas, texto, paginas }   (usa o pdf.js, carregado sob demanda)
   ExtratoPDF.extrair(linhas)      -> { movimentos: [{ data, descricao, valor, tipo, saldo }], banco, periodo, avisos }
   O extrair é puro (sem navegador) para dar para testar com node. */
(function (raiz) {
  "use strict";
  const VERSAO_PDFJS = "6.5.438";
  const CDN = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${VERSAO_PDFJS}/legacy/build/`;
  let pdfjsPromessa = null;

  async function carregarPdfjs() {
    if (raiz.pdfjsLib) return raiz.pdfjsLib;
    if (!pdfjsPromessa) {
      pdfjsPromessa = import(CDN + "pdf.min.mjs").then((lib) => {
        // O worker precisa ser da mesma origem: um "embrulho" em blob importa o arquivo do CDN
        try {
          const blob = new Blob([`import "${CDN}pdf.worker.min.mjs";`], { type: "text/javascript" });
          lib.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(blob), { type: "module" });
        } catch {
          lib.GlobalWorkerOptions.workerSrc = CDN + "pdf.worker.min.mjs";
        }
        return lib;
      }).catch((e) => { pdfjsPromessa = null; throw e; });
    }
    return pdfjsPromessa;
  }

  // Junta os pedaços de texto de cada página em linhas (mesma altura), da esquerda para a direita
  function montarLinhas(itensPagina, pagina) {
    const itens = itensPagina.filter((i) => i.str && i.str.trim()).map((i) => ({ x: i.transform[4], y: i.transform[5], w: i.width || 0, h: Math.abs(i.transform[3]) || i.height || 8, str: i.str }));
    itens.sort((a, b) => b.y - a.y || a.x - b.x);
    const linhas = [];
    for (const it of itens) {
      const tol = Math.max(2, it.h * 0.45);
      let l = linhas.find((z) => Math.abs(z.y - it.y) <= tol);
      if (!l) { l = { y: it.y, pagina, itens: [] }; linhas.push(l); }
      l.itens.push(it);
    }
    linhas.sort((a, b) => b.y - a.y);
    for (const l of linhas) {
      l.itens.sort((a, b) => a.x - b.x);
      // Pedaços colados (sem espaço visível entre eles) viram uma palavra só
      const juntos = [];
      for (const it of l.itens) {
        const ant = juntos[juntos.length - 1];
        if (ant && it.x - (ant.x + ant.w) < Math.max(1, it.h * 0.15)) { ant.str += it.str; ant.w = it.x + it.w - ant.x; }
        else juntos.push({ ...it });
      }
      l.itens = juntos;
      l.texto = juntos.map((i) => i.str.trim()).join(" ").replace(/\s+/g, " ").trim().normalize("NFC");
      for (const i of juntos) i.str = i.str.normalize("NFC");
    }
    return linhas;
  }

  async function ler(arquivo, senha) {
    const lib = await carregarPdfjs();
    const dados = arquivo instanceof ArrayBuffer ? arquivo : await arquivo.arrayBuffer();
    const tarefa = lib.getDocument({ data: new Uint8Array(dados), password: senha || undefined, isEvalSupported: false });
    const doc = await tarefa.promise;
    const linhas = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const pg = await doc.getPage(p);
      const tc = await pg.getTextContent();
      linhas.push(...montarLinhas(tc.items, p));
    }
    await tarefa.destroy();
    return { linhas, paginas: linhas.length ? linhas[linhas.length - 1].pagina : 0, texto: linhas.map((l) => l.texto).join("\n") };
  }

  /* ---------- interpretação ---------- */
  const MESES = { jan: 1, fev: 2, mar: 3, abr: 4, mai: 5, jun: 6, jul: 7, ago: 8, set: 9, out: 10, nov: 11, dez: 12, feb: 2, apr: 4, may: 5, aug: 8, sep: 9, oct: 10, dec: 12 };
  const semAcento = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const pad = (n) => String(n).padStart(2, "0");
  const ano4 = (a) => (a.length === 2 ? 2000 + Number(a) : Number(a));
  const valida = (a, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && a >= 2000 && a <= 2100;

  // Valor em reais: 1.234,56 | -1.234,56 | R$ 1.234,56 | -R$ 12,00 | 1.234,56 D | 1.234,56- | 12,00 (+)
  const RE_VALOR = /(^|[^\d.,\/])(\(?[-+−–]?\s?(?:R\$\s?)?[-+−–]?\s?\d{1,3}(?:\.\d{3})*,\d{2}\)?|\(?[-+−–]?\s?(?:R\$\s?)?\d+,\d{2}\)?)(\s?(?:\(\s?[-+]\s?\)|[-+](?![\d])|[DC](?![A-Za-z\d])|\*))?/g;
  // Datas: 05/12/2026, 05/12/26, 05-12-2026, 05.12.2026, 05/12, 05 DEZ 2026, 05/DEZ, 5 de dezembro de 2026
  const RE_DATA_NUM = /(^|[^\d])(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{4}|\d{2}))?(?![\d,])/;
  const RE_DATA_EXT = /(^|[^\dA-Za-z])(\d{1,2})(?:\s+de\s+|\s*[\/ -]\s*)(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\.?(?:(?:\s+de\s+|\s*[\/ -]\s*)(\d{4}|\d{2}))?(?![A-Za-z])/i;

  function acharData(txt, anoPadrao) {
    const t = semAcento(txt);
    let m = t.match(RE_DATA_NUM), e = t.match(RE_DATA_EXT);
    // Fica com a que aparece primeiro na linha
    if (m && e && e.index < m.index) m = null;
    if (m) {
      const d = Number(m[2]), mes = Number(m[3]), a = m[4] ? ano4(m[4]) : null;
      if (valida(a || anoPadrao || 2000, mes, d)) return { d, m: mes, a, ini: m.index + m[1].length, fim: m.index + m[0].length };
    }
    if (e) {
      const d = Number(e[2]), mes = MESES[e[3].toLowerCase().slice(0, 3)], a = e[4] ? ano4(e[4]) : null;
      if (valida(a || anoPadrao || 2000, mes, d)) return { d, m: mes, a, ini: e.index + e[1].length, fim: e.index + e[0].length };
    }
    return null;
  }

  function valoresDaLinha(linha) {
    // Procura em cada pedaço para saber a posição (x) de cada valor
    const out = [];
    const fontes = linha.itens && linha.itens.length ? linha.itens : [{ x: 0, w: 0, str: linha.texto }];
    for (const it of fontes) {
      RE_VALOR.lastIndex = 0; let m;
      while ((m = RE_VALOR.exec(it.str))) {
        const bruto = m[2], suf = (m[3] || "").replace(/\s/g, "").toUpperCase();
        const num = Number(bruto.replace(/[^\d,]/g, "").replace(",", "."));
        if (!isFinite(num)) continue;
        let sinal = 0;
        if (/[-−–]/.test(bruto) || /^\(.*\)$/.test(bruto.trim()) || suf === "D" || suf === "-" || suf === "(-)" || suf === "*") sinal = -1;
        else if (/\+/.test(bruto) || suf === "C" || suf === "+" || suf === "(+)") sinal = 1;
        const ini = m.index + m[1].length, fim = m.index + m[0].length;
        const frac = it.str.length ? (ini + (fim - ini) / 2) / it.str.length : 0.5;
        out.push({ valor: num, sinal, x: it.x + (it.w || 0) * frac, item: it, ini, fim });
      }
    }
    return out;
  }

  const RE_SALDO = /\b(saldo|s\s?a\s?l\s?d\s?o)\b/i;
  const RE_IGNORAR = /\b(total(?:\s+de)?\s+(?:entradas|saidas|creditos|debitos|geral)|saldo\s+(?:anterior|inicial|final|do dia|em conta|disponivel|bloqueado|atual|total|aplicado)|limite\s+(?:da conta|disponivel|cheque)|resumo|rendimento\s+bruto\s+do\s+mes)\b/i;
  const RE_CABECALHO = /\b(pagina|pag\.|extrato|agencia|ag\.|conta corrente|cnpj|cpf|sac|ouvidoria|periodo|emitido|emissao|data\s+(?:descricao|historico|lancamento)|historico|lancamentos?\s+futuros|central de atendimento|www\.|https?:|deficiente|ligue|cooperativa|associado|titular|gerado em|impresso)\b/i;

  // Colunas Crédito / Débito / Saldo (quando o banco separa entradas e saídas em colunas)
  function acharColunas(linha) {
    const col = {};
    for (const it of linha.itens || []) {
      const t = semAcento(it.str).toLowerCase().trim(), cx = it.x + (it.w || 0) / 2;
      if (/^(credito|creditos|entradas?|receitas?)\b/.test(t)) col.credito = cx;
      else if (/^(debito|debitos|saidas?|despesas?)\b/.test(t)) col.debito = cx;
      else if (/^saldo\b/.test(t)) col.saldo = cx;
      else if (/^valor\b/.test(t)) col.valor = cx;
    }
    return (col.credito != null && col.debito != null) || (col.saldo != null && col.valor != null) ? col : null;
  }

  // Descrição = texto da linha sem a data e sem os valores
  function limparDescricao(txt, data) {
    let s = data ? txt.slice(0, data.ini) + " " + txt.slice(data.fim) : txt;
    RE_VALOR.lastIndex = 0;
    s = s.replace(RE_VALOR, (m0, p1) => p1 + " ");
    return s.replace(/\s+/g, " ").replace(/^[\s\-–|:;.,]+|[\s\-–|:;,]+$/g, "").trim();
  }

  function extrair(linhas) {
    const texto = linhas.map((l) => l.texto).join("\n");
    const tsa = semAcento(texto);
    const avisos = [];

    // Ano padrão (quando a linha só tem dia/mês): o ano mais citado nas datas completas do arquivo
    const anos = {};
    for (const m of tsa.matchAll(/\b\d{1,2}[\/.-]\d{1,2}[\/.-](\d{4})\b/g)) anos[m[1]] = (anos[m[1]] || 0) + 1;
    for (const m of tsa.matchAll(/\b\d{1,2}\s+de\s+[a-z]+\s+de\s+(\d{4})\b/gi)) anos[m[1]] = (anos[m[1]] || 0) + 1;
    const anoPadrao = Number(Object.entries(anos).sort((a, b) => b[1] - a[1])[0]?.[0]) || new Date().getFullYear();
    // Período do extrato (para virar o ano certo em extratos de dezembro a janeiro)
    const per = tsa.match(/(\d{2})\/(\d{2})\/(\d{4})\s*(?:a|ate|-|–)\s*(\d{2})\/(\d{2})\/(\d{4})/i);
    const periodo = per ? { de: `${per[3]}-${per[2]}-${per[1]}`, ate: `${per[6]}-${per[5]}-${per[4]}` } : null;
    const banco = (tsa.match(/\b(sicredi|sicoob|inter|nubank|nu pagamentos|itau|bradesco|santander|caixa|banco do brasil|c6|btg|mercado pago|picpay|unicred|cresol|stone|pagbank|pagseguro|safra|original|neon)\b/i) || [])[1] || "";
    const fatura = /\bfatura\b/i.test(tsa) && /\b(cartao|vencimento|pagamento minimo)\b/i.test(tsa);

    const montarData = (dt) => {
      let a = dt.a;
      if (!a) {
        a = anoPadrao;
        if (periodo) { const [pa, pm] = periodo.ate.split("-").map(Number), [ia] = periodo.de.split("-").map(Number); a = dt.m > pm && ia < pa ? ia : pa; }
      }
      return `${a}-${pad(dt.m)}-${pad(dt.d)}`;
    };

    const movs = [];
    let colunas = null, dataAtual = null, saldoAnterior = null, buffer = [], ultimo = null, paginaAtual = 0;
    const despejarBuffer = (paraProximo) => {
      if (!buffer.length) return;
      if (paraProximo) { paraProximo.descricao = (buffer.join(" ") + " " + paraProximo.descricao).trim(); }
      else if (ultimo && ultimo.extras < 2) { ultimo.descricao = (ultimo.descricao + " " + buffer.slice(0, 2 - ultimo.extras).join(" ")).trim(); ultimo.extras += buffer.length; }
      buffer = [];
    };

    for (const linha of linhas) {
      if (linha.pagina !== paginaAtual) { despejarBuffer(null); ultimo = null; paginaAtual = linha.pagina; }
      const txt = linha.texto; if (!txt) continue;
      const tsl = semAcento(txt);
      const c = acharColunas(linha); if (c) { colunas = c; despejarBuffer(null); ultimo = null; continue; }
      const data = acharData(txt, anoPadrao);
      // A data só conta como data do movimento se estiver no começo da linha
      const dataNoInicio = data && data.ini <= 3;
      const valores = valoresDaLinha(linha);

      if (dataNoInicio) dataAtual = montarData(data);

      if (!valores.length) {
        // Linha sem valor: cabeçalho de dia, rodapé ou continuação da descrição
        if (dataNoInicio || RE_CABECALHO.test(tsl) || RE_IGNORAR.test(tsl) || txt.length > 90) { despejarBuffer(null); ultimo = null; continue; }
        if (dataAtual) buffer.push(txt);
        continue;
      }
      if (RE_IGNORAR.test(tsl) || (RE_SALDO.test(tsl) && !/\b(pix|ted|doc|transf|pagamento|compra|tarifa)\b/i.test(tsl))) {
        // Linha de saldo: guarda o saldo para conferir o sinal dos próximos
        const v = valores[valores.length - 1]; saldoAnterior = v.sinal < 0 ? -v.valor : v.valor;
        despejarBuffer(null); ultimo = null; continue;
      }
      if (!dataAtual) continue;

      // Qual dos valores é o do movimento e qual é o saldo
      let mov = null, saldo = null, tipo = null;
      if (colunas) {
        const perto = (v) => { let best = null, dist = Infinity; for (const [k, cx] of Object.entries(colunas)) { const d = Math.abs(v.x - cx); if (d < dist) { dist = d; best = k; } } return best; };
        for (const v of valores) {
          const k = perto(v);
          if (k === "saldo") saldo = v;
          else if (!mov) { mov = v; if (k === "credito") tipo = "entrada"; else if (k === "debito") tipo = "saida"; }
        }
      }
      if (!mov) { mov = valores[0]; if (valores.length >= 2) saldo = valores[valores.length - 1]; }
      if (!tipo) {
        if (mov.sinal < 0) tipo = "saida";
        else if (mov.sinal > 0) tipo = "entrada";
        else if (saldo && saldoAnterior != null) {
          const s = saldo.sinal < 0 ? -saldo.valor : saldo.valor;
          if (Math.abs(saldoAnterior - mov.valor - s) < 0.011) tipo = "saida";
          else if (Math.abs(saldoAnterior + mov.valor - s) < 0.011) tipo = "entrada";
        }
        if (!tipo) tipo = /\b(debito|deb\.?|pagamento|pagto|pgto|compra|tarifa|saque|enviad[oa]|pix\s+env|ted\s+env|transf(?:erencia)?\s+env|boleto\s+pago|iof|juros|anuidade)\b/i.test(tsl) && !/\b(recebid[oa]|credito|estorno|devolu)/i.test(tsl) ? "saida" : fatura ? "saida" : "entrada";
      }
      if (saldo) saldoAnterior = saldo.sinal < 0 ? -saldo.valor : saldo.valor;
      else if (saldoAnterior != null) saldoAnterior = Math.round((saldoAnterior + (tipo === "entrada" ? mov.valor : -mov.valor)) * 100) / 100;
      if (!mov.valor) continue;

      const descricao = limparDescricao(txt, dataNoInicio ? data : null);
      const novo = { data: dataNoInicio ? montarData(data) : dataAtual, descricao, valor: Math.round(mov.valor * 100) / 100, tipo, saldo: saldo ? saldo.valor : null, extras: 0 };
      if (!descricao) { despejarBuffer(novo); }
      else despejarBuffer(null);
      if (!novo.descricao) novo.descricao = "MOVIMENTAÇÃO";
      movs.push(novo); ultimo = novo;
    }
    despejarBuffer(null);
    for (const m of movs) { delete m.extras; m.descricao = m.descricao.replace(/\s+/g, " ").trim(); }
    if (!linhas.length) avisos.push("O PDF não tem texto (parece uma imagem escaneada). Baixe o extrato direto do aplicativo ou do internet banking.");
    else if (!movs.length) avisos.push("Não reconheci movimentações neste PDF. Se puder, mande o extrato em OFX, ou me envie este PDF para eu ajustar a leitura deste banco.");
    return { movimentos: movs, banco, periodo, fatura, avisos };
  }

  const api = { ler, extrair, montarLinhas, carregarPdfjs, VERSAO_PDFJS };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else raiz.ExtratoPDF = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
