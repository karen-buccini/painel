/**
 * fetch-hubspot.js
 * ---------------------------------------------------------------------------
 * Busca no HubSpot tudo que o painel mostra automaticamente e imprime um JSON
 * no stdout. O merge-and-save.js aplica esse JSON por cima do data.json,
 * preservando os slides manuais.
 *
 * Requer a variável de ambiente HUBSPOT_TOKEN (app privado com escopo
 * crm.objects.deals.read e crm.objects.owners.read).
 *
 * CADA CONSULTA AQUI É CÓPIA DE UM RELATÓRIO SALVO DO PORTAL 44743501. O
 * número do relatório está em cima de cada função. Se alguém mexer no
 * relatório lá dentro, é aqui que se acerta — e a forma de conferir é sempre
 * a mesma: abrir o relatório e comparar o número com o do painel.
 * ---------------------------------------------------------------------------
 */

const TOKEN = process.env.HUBSPOT_TOKEN;
if (!TOKEN) {
  console.error('Erro: HUBSPOT_TOKEN não definido.');
  process.exit(1);
}

const BASE = 'https://api.hubapi.com';

/* --------------------------------------------------------------------- */
/* Datas                                                                  */
/* --------------------------------------------------------------------- */

/**
 * Deslocamento do fuso de São Paulo num dado instante, em milissegundos.
 *
 * Isto existe porque a rotina roda num servidor em UTC. `new Date(ano, mes, 1)`
 * lá dentro dá meia-noite UTC, não meia-noite de São Paulo — três horas antes.
 * Era esse o motivo de o forecasting do painel vir meio milhão abaixo do
 * relatório: negócios que fecham depois das 21h do último dia do mês caíam
 * fora da janela.
 */
function deslocamentoSaoPaulo(instante) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(
    f.formatToParts(new Date(instante)).map((x) => [x.type, x.value])
  );
  const comoSeFosseUtc = Date.UTC(
    +p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second
  );
  return comoSeFosseUtc - instante;
}

/** Epoch (ms) de uma data/hora civil de São Paulo. */
function emSaoPaulo(ano, mes, dia, h = 0, min = 0, s = 0) {
  const palpite = Date.UTC(ano, mes, dia, h, min, s);
  return palpite - deslocamentoSaoPaulo(palpite);
}

/** Mês vigente. Nunca uma data escrita à mão. */
function mesVigente() {
  const agora = new Date(
    new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })
  );
  const ano = agora.getFullYear();
  const mes = agora.getMonth();
  return {
    ano,
    mes: mes + 1,
    dia: agora.getDate(),
    // Propriedades do tipo `date` guardam meia-noite UTC — sem fuso.
    inicioData: String(Date.UTC(ano, mes, 1)),
    fimData: String(Date.UTC(ano, mes + 1, 0)),
    // Propriedades `datetime` guardam um instante: usa-se o fuso de São Paulo.
    inicioHora: String(emSaoPaulo(ano, mes, 1)),
    fimHora: String(emSaoPaulo(ano, mes + 1, 1) - 1),
  };
}

/* --------------------------------------------------------------------- */
/* IDs deste portal (44743501)                                            */
/* --------------------------------------------------------------------- */

const PIPELINES = {
  COMERCIAL: '670574125',
  FRETE: '877239977',
  RETARGETING: '670475949',
};

// Etapas que caracterizam cliente ativado.
const STAGES_ATIVADO = ['983479988', '1208919954'];

// Pipeline Farming, etapa "Negócio ganho": o que de fato fechou no mês.
const STAGE_FARMING_GANHO = '1412586080';
const STAGE_EMBARQUE = '1315985497';
const DATE_RETARGETING = 'hs_v2_date_entered_983301662';

// Cards do pipeline Retarget que contam num mês diferente do mês em que
// entraram em "Oportunidade Qualificada" (ID do negócio -> 'AAAA-MM').
// Fora do mês indicado, não entram na coluna Retargeting do Desempenho.
// Censi e SB Trade entraram em 03/11/2026, mas a Karen considera as duas só
// em outubro (24/11/2026).
const RETARGET_MES_CONTADO = {
  '66486445883': '2026-10', // CENSI INDUSTRIA DE PRODUTOS HIDROSSANITARIOS SA
  '67307204901': '2026-10', // SB TRADE COMERCIO EXTERIOR LTDA
};

/* --------------------------------------------------------------------- */
/* Cliente HTTP                                                           */
/* --------------------------------------------------------------------- */

/**
 * Busca paginada, com repeticao quando o HubSpot recusa por excesso de
 * requisicoes.
 *
 * ESTE ERA O BUG QUE APAGAVA O PAINEL. A versao anterior fazia `continue` ao
 * receber 429; como isso pula para a condicao do `do/while` e `after` ainda
 * era undefined na primeira pagina, o laco terminava e a funcao devolvia uma
 * lista VAZIA — sem erro, sem aviso. A rotina seguia feliz e gravava o vazio
 * por cima do painel. Foi o que zerou a meta em 28/09 e o que esvaziou o
 * forecasting por farmer em 25/09: some uma secao diferente a cada vez,
 * conforme qual das consultas paralelas levava o 429.
 *
 * Agora cada pagina e repetida com espera crescente, e se mesmo assim nao vier,
 * a funcao levanta erro — a rotina falha alto, em vez de gravar vazio.
 */
async function buscarNegocios(filters, properties) {
  return buscarObjetos('deals', filters, properties);
}

/** Mesma busca paginada e com repetição, para qualquer objeto do CRM. */
async function buscarObjetos(tipo, filters, properties) {
  const resultados = [];
  let after;

  for (;;) {
    const corpo = { filterGroups: [{ filters }], properties, limit: 100 };
    if (after) corpo.after = after;

    let pagina = null;
    for (let tentativa = 1; tentativa <= 6; tentativa++) {
      const res = await fetch(`${BASE}/crm/v3/objects/${tipo}/search`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(corpo),
      });

      if (res.ok) { pagina = await res.json(); break; }

      if (res.status === 429 || res.status >= 500) {
        const espera = 1000 * 2 ** (tentativa - 1);
        console.error(`HubSpot ${res.status}; repetindo em ${espera}ms (tentativa ${tentativa} de 6)`);
        await new Promise((r) => setTimeout(r, espera));
        continue;
      }

      throw new Error(`HubSpot ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }

    if (!pagina) {
      throw new Error('O HubSpot recusou a busca em todas as 6 tentativas (limite de requisições).');
    }

    resultados.push(...pagina.results);
    after = pagina.paging && pagina.paging.next && pagina.paging.next.after;
    if (!after) return resultados;
  }
}

let cacheOwners = null;
async function owners() {
  if (cacheOwners) return cacheOwners;
  const mapa = {};
  // Só proprietários ativos. Quem foi desativado no HubSpot sai dos rankings
  // (decisão de 04/12/2026; antes aparecia como "Owner 799664317").
  let after;
  do {
    const qs = new URLSearchParams({ limit: '100' });
    if (after) qs.set('after', after);
    const res = await fetch(`${BASE}/crm/v3/owners?${qs}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    if (!res.ok) break;
    const pagina = await res.json();
    for (const o of pagina.results) {
      mapa[o.id] = [o.firstName, o.lastName].filter(Boolean).join(' ').trim() || o.email;
    }
    after = pagina.paging && pagina.paging.next && pagina.paging.next.after;
  } while (after);
  cacheOwners = mapa;
  return mapa;
}

/**
 * Proprietário ativo no HubSpot? Os desativados ficam fora dos rankings.
 * Se a lista de proprietários veio vazia (consulta falhou), ninguém é cortado.
 */
const ativo = (nomes, id) => !Object.keys(nomes).length || id in nomes;

const num = (v) => (v ? Number(v) || 0 : 0);

/** 'Quente  (Quente)' -> 'quente'. O HubSpot devolve o rótulo com sufixo. */
const temp = (v) => String(v || '').replace(/\s*\(.*\)\s*$/, '').trim().toLowerCase();

/**
 * Nome de cliente legível numa TV.
 *
 * O CRM guarda "EGGERDING BRASIL MINERAIS INDUSTRIAIS LTDA" e "PNEUTEK -
 * Crédito". Na tela isso vira ruído: tira-se o sufixo de produto, a forma
 * societária e o caixa alta. É só apresentação — o dado não muda.
 */
function nomeDeCliente(bruto) {
  let n = String(bruto || '').trim();
  n = n.replace(/\s*[-–]\s*(cr[ée]dito|c[âa]mbio|frete|conta de c[âa]mbio|new deal).*$/i, '');
  // 'ltd' sem o A acontece no CRM (CAP TRADE ... DISTRIBUICAO LTD) e sobrava
  // um 'Ltd' solto no fim do nome na TV.
  n = n.replace(/\s*\b(ltda|ltd|s\.?\s?a\.?|me|epp|eireli|s\/a)\b\.?\s*$/i, '');
  n = n.replace(/\s+/g, ' ').trim();
  // Caixa alta vira Capitalizado; nomes já mistos ficam como estão.
  if (n === n.toUpperCase()) {
    const minusculas = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);
    n = n.toLowerCase().split(' ').map((p, i) =>
      i > 0 && minusculas.has(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)
    ).join(' ');
  }
  return n;
}

/* --------------------------------------------------------------------- */
/* Consultas                                                              */
/* --------------------------------------------------------------------- */

/**
 * Ativações do mês: volume ativado, clientes, crédito aprovado e ranking de
 * closing. Etapas de ativado + data_da_ativacao no mês.
 */
async function ativacoes() {
  const p = mesVigente();
  const negocios = await buscarNegocios(
    [
      { propertyName: 'dealstage', operator: 'IN', values: STAGES_ATIVADO },
      { propertyName: 'data_da_ativacao', operator: 'BETWEEN', value: p.inicioData, highValue: p.fimData },
    ],
    ['dealname', 'volume_ativado', 'limite_aprovado_credito', 'data_da_ativacao', 'hubspot_owner_id']
  );

  const nomes = await owners();
  const porCloser = {};
  for (const d of negocios) {
    const dono = d.properties.hubspot_owner_id;
    if (!dono) continue;
    porCloser[dono] = porCloser[dono] || { valor: 0, negocios: 0 };
    porCloser[dono].valor += num(d.properties.volume_ativado);
    porCloser[dono].negocios += 1;
  }

  return {
    volumeAtivado: negocios.reduce((s, d) => s + num(d.properties.volume_ativado), 0),
    clientesAtivados: negocios.length,
    creditoAprovado: negocios.reduce((s, d) => s + num(d.properties.limite_aprovado_credito), 0),
    clientesLista: negocios
      .sort((a, b) => num(b.properties.volume_ativado) - num(a.properties.volume_ativado))
      .map((d) => nomeDeCliente(d.properties.dealname)),
    closers: Object.entries(porCloser)
      .filter(([id]) => ativo(nomes, id))
      .map(([id, v]) => ({ name: nomes[id] || `Owner ${id}`, value: v.valor, deals: v.negocios }))
      .sort((a, b) => b.value - a.value),
  };
}

/** Devolve os acentos que o CRM perde em caixa alta ("COMERCIO" -> "Comércio"). */
function acentuar(nome) {
  const troca = {
    Comercio: 'Comércio', Importacao: 'Importação', Exportacao: 'Exportação',
    Distribuicao: 'Distribuição', Industria: 'Indústria', Logistica: 'Logística',
    Servicos: 'Serviços', Solucoes: 'Soluções', Eletronicos: 'Eletrônicos',
  };
  return nome.replace(/[A-Za-z]+/g, (p) => troca[p] || p);
}

/**
 * Destaques "Novo cliente ativado": toda ativação dos últimos 7 dias ganha uma
 * tela na TV (Karen, 29/12/2026). A janela é por data, não por mês: ativação
 * do dia 28 continua em destaque depois da virada.
 *
 * Aparecem o dono do negócio e o "Nome BDR/ Hunter/ Farmer", os mesmos dois do
 * aviso do Slack. Quem foi desativado no HubSpot fica de fora.
 */
async function destaquesDeAtivacao() {
  const DIA = 864e5;
  const p = mesVigente();
  const hoje = Date.UTC(p.ano, p.mes - 1, p.dia); // `date` = meia-noite UTC
  const negocios = await buscarNegocios(
    [
      { propertyName: 'dealstage', operator: 'IN', values: STAGES_ATIVADO },
      { propertyName: 'data_da_ativacao', operator: 'BETWEEN', value: String(hoje - 7 * DIA), highValue: String(hoje) },
    ],
    ['dealname', 'volume_ativado', 'limite_aprovado_credito', 'data_da_ativacao',
      'hubspot_owner_id', 'nome_bdr__hunter__farmer_']
  );
  const nomes = await owners();
  return negocios
    .filter((d) => {
      // Sem o valor a tela sairia pela metade; a próxima rodada tenta de novo.
      if (num(d.properties.volume_ativado) > 0) return true;
      console.error(`Aviso: "${d.properties.dealname}" foi ativado sem valor; a tela sai quando o valor for preenchido.`);
      return false;
    })
    .sort((a, b) => a.properties.data_da_ativacao.localeCompare(b.properties.data_da_ativacao))
    .map((d) => {
      const ids = [...new Set([d.properties.hubspot_owner_id, d.properties.nome_bdr__hunter__farmer_])];
      const ate = new Date(Date.parse(d.properties.data_da_ativacao.slice(0, 10)) + 7 * DIA);
      return {
        negocioId: d.id,
        client: acentuar(nomeDeCliente(d.properties.dealname)),
        pessoas: ids.filter((id) => id && nomes[id]).map((id) => ({ name: nomes[id].trim() })),
        valorAtivado: num(d.properties.volume_ativado),
        limiteAprovado: num(d.properties.limite_aprovado_credito) || null,
        visivelAte: ate.toISOString().slice(0, 10),
      };
    });
}

/**
 * Forecasting closing — relatório 140793599
 * ("Forecasting do quarter - Por mês (volume)").
 *
 * O relatório abre o quarter inteiro e quebra por mês; o painel mostra só o
 * mês vigente, então aqui o recorte de closedate já vem no mês. Antes a
 * consulta pegava o quarter e filtrava o mês depois, em JavaScript, com as
 * bordas em UTC — e o painel ficava R$ 500 mil abaixo do relatório.
 */
async function forecastingClosing() {
  const p = mesVigente();
  const negocios = await buscarNegocios(
    [
      { propertyName: 'pipeline', operator: 'IN', values: [PIPELINES.COMERCIAL] },
      { propertyName: 'dealstage', operator: 'IN', values: ['983479985', '983479986', '983479987', '1268615190'] },
      { propertyName: 'macro_canal', operator: 'IN', values: ['Direto', 'Farming', 'Parceirias', 'Trading'] },
      // O relatorio tem DOIS grupos de filtro, unidos por OU, e as listas de
      // dono nao sao iguais: o primeiro grupo tem nove donos e o segundo, oito.
      // Como os grupos sao OU, vale a uniao — ou seja, os nove. Faltava aqui o
      // 98520710 (Josemir Sousa, que entrou no time em setembro), e com ele
      // sumiam tres negocios mornos de outubro: MKRAFT (400k), IKIGAI (500k) e
      // MACLER (600k). Exatamente os R$ 1,5 mi que o painel mostrava a menos.
      { propertyName: 'hubspot_owner_id', operator: 'IN', values: ['746504206', '19342453', '1115600915', '252246912', '1411261526', '84532627', '89091132', '2069515993', '98520710'] },
      { propertyName: 'closedate', operator: 'BETWEEN', value: p.inicioHora, highValue: p.fimHora },
    ],
    ['dealname', 'amount', 'temperatura_do_negocio', 'closedate', 'hubspot_owner_id']
  );

  const nomes = await owners();
  const soma = (t) => negocios
    .filter((d) => temp(d.properties.temperatura_do_negocio) === t)
    .reduce((s, d) => s + num(d.properties.amount), 0);

  const peso = (d) => {
    const t = temp(d.properties.temperatura_do_negocio);
    return t === 'quente' ? 2 : t === 'morno' ? 1 : 0;
  };

  return {
    quenteTotal: soma('quente'),
    mornoTotal: soma('morno'),
    top3: [...negocios]
      .sort((a, b) => peso(b) - peso(a) || num(b.properties.amount) - num(a.properties.amount))
      .slice(0, 3)
      .map((d) => ({
        name: nomeDeCliente(d.properties.dealname),
        value: num(d.properties.amount),
        temp: temp(d.properties.temperatura_do_negocio) || 'frio',
        owner: nomes[d.properties.hubspot_owner_id] || null,
      })),
  };
}

/**
 * Fechado por farmer: negócios do pipeline Farming em "Negócio ganho", mês
 * vigente por closedate, quebrados pela propriedade `operacao` — não
 * `tipo_de_operacao`, que foi o palpite errado da primeira versão e trazia o
 * pipeline de farming inteiro, sem recorte de data.
 *
 * Até 06/11/2026 a tela era "Forecasting por farmer" e contava a etapa "Em
 * negociação" (relatório 347059207). A Karen pediu só o fechado, igual às
 * colunas dos outros vendedores, e as colunas foram para a página do Closing.
 *
 * `operacao` é de múltipla escolha: vem como "Reativação;Renovação" quando o
 * negócio tem as duas. Antes o texto inteiro virava uma chave que não batia
 * com coluna nenhuma; agora o negócio entra em cada coluna marcada.
 */
const OPERACOES_FARMER = ['Aumento de volume tomado', 'Reativação', 'Renovação'];

// Negócios marcados com mais de uma operação no HubSpot que devem contar numa
// só coluna, por decisão da Karen. ID do negócio → operação que vale.
const OPERACAO_FIXA = {
  '67368827822': 'Reativação', // REICON (Reativação;Renovação), 06/11/2026
};

async function forecastingFarmer() {
  const p = mesVigente();
  const negocios = await buscarNegocios(
    [
      { propertyName: 'dealstage', operator: 'IN', values: [STAGE_FARMING_GANHO] },
      { propertyName: 'operacao', operator: 'IN', values: OPERACOES_FARMER },
      { propertyName: 'closedate', operator: 'BETWEEN', value: p.inicioHora, highValue: p.fimHora },
    ],
    ['dealname', 'amount', 'operacao', 'closedate', 'hubspot_owner_id']
  );

  const nomes = await owners();
  const porOperacao = {}; // operação → dono → valor fechado
  for (const d of negocios) {
    const dono = d.properties.hubspot_owner_id;
    if (!dono) continue;
    const ops = OPERACAO_FIXA[d.id]
      ? [OPERACAO_FIXA[d.id]]
      : String(d.properties.operacao || '').split(';').map((o) => o.trim()).filter(Boolean);
    for (const op of ops) {
      porOperacao[op] = porOperacao[op] || {};
      porOperacao[op][dono] = (porOperacao[op][dono] || 0) + num(d.properties.amount);
    }
  }

  const lista = (op) => Object.entries(porOperacao[op] || {})
    .filter(([id]) => ativo(nomes, id))
    .map(([id, v]) => ({ name: nomes[id] || `Owner ${id}`, value: v }))
    .filter((f) => f.value > 0)
    .sort((a, b) => b.value - a.value);

  // Chaveado pelo nome da operação, que é o mesmo nome da coluna no painel.
  const saida = {};
  for (const op of OPERACOES_FARMER) saida[op] = lista(op);
  return saida;
}

/**
 * Parcerias farming — relatório 149259364 ("Oportunidades - Este Mês").
 *
 * Contagem de negócios por pessoa de BDR/hunter/farmer, com a regra de
 * pontuação da Stella: negócio marcado como Small Lead vale 0,5 oportunidade;
 * os demais valem 1.
 */
// 82184823 = Amanda Pczbiowski (onboarding, incluída pela Karen em 18/11).
// 100490438 = Joana Lopes (time de parcerias farming, incluída pela Karen em 30/11).
const BDR_FARMING = ['2069515993', '83054562', '85322310', '1566756950', '98365645', '82184823', '100490438'];

async function parceriasFarming() {
  const p = mesVigente();
  const negocios = await buscarNegocios(
    [
      { propertyName: 'pipeline', operator: 'IN', values: [PIPELINES.COMERCIAL] },
      { propertyName: 'nome_bdr__hunter__farmer_', operator: 'IN', values: BDR_FARMING },
      { propertyName: 'data_da_oportunidade', operator: 'BETWEEN', value: p.inicioData, highValue: p.fimData },
    ],
    ['dealname', 'nome_bdr__hunter__farmer_', 'small_lead']
  );

  const nomes = await owners();
  const porPessoa = {};
  for (const d of negocios) {
    const bdr = d.properties.nome_bdr__hunter__farmer_;
    if (!bdr) continue;
    const sl = String(d.properties.small_lead || '').toLowerCase();
    const vale = sl === 'true' || sl === 'sim' ? 0.5 : 1;
    porPessoa[bdr] = (porPessoa[bdr] || 0) + vale;
  }

  return Object.entries(porPessoa)
    .filter(([id]) => ativo(nomes, id))
    .map(([id, v]) => ({ name: nomes[id] || `Owner ${id}`, oportunidades: Number(v.toFixed(1)) }))
    .sort((a, b) => b.oportunidades - a.oportunidades);
}

/**
 * Retargeting: cards do pipeline Retarget que entraram na etapa
 * "Oportunidade Qualificada" no mês, contados pelo proprietário do negócio
 * (regra da Karen, 24/11/2026: "olhe sempre o proprietário do negócio quando
 * no funil de retarget"). Entre 06/11 e 24/11 contava pelo campo "Nome BDR/
 * Hunter/ Farmer", e card sem BDR preenchido ficava de fora mesmo tendo dono
 * (Mega Pack, 23/11). Card sem proprietário não entra na contagem.
 *
 * Vale qualquer dono, de qualquer time. Antes havia também um filtro pelo
 * time de retargeting (60328493), e quem respondia por oportunidade de
 * retargeting sem estar nesse time ficava de fora da coluna.
 *
 * Antes devolvia so a contagem do mes, e o painel tinha um nome fixo escrito
 * no data.json para pendurar esse numero. Agora devolve a lista de donos das
 * oportunidades, igual as outras colunas: quem aparece na TV e quem de fato
 * tem oportunidade no mes, sem ninguem precisar editar nome na mao.
 */
async function retargeting() {
  const p = mesVigente();
  const negocios = await buscarNegocios(
    [
      { propertyName: 'pipeline', operator: 'IN', values: [PIPELINES.RETARGETING] },
      { propertyName: DATE_RETARGETING, operator: 'BETWEEN', value: p.inicioHora, highValue: p.fimHora },
    ],
    ['dealname', 'hubspot_owner_id']
  );

  const nomes = await owners();
  const porPessoa = {};
  const mesAtual = `${p.ano}-${String(p.mes).padStart(2, '0')}`;
  for (const d of negocios) {
    const mesContado = RETARGET_MES_CONTADO[String(d.id)];
    if (mesContado && mesContado !== mesAtual) continue;
    const dono = d.properties.hubspot_owner_id;
    if (!dono) continue;
    porPessoa[dono] = (porPessoa[dono] || 0) + 1;
  }

  return Object.entries(porPessoa)
    .filter(([id]) => ativo(nomes, id))
    .map(([id, v]) => ({ name: nomes[id] || `Owner ${id}`, oportunidades: v }))
    .sort((a, b) => b.oportunidades - a.oportunidades);
}

/**
 * Crédito aprovado no mês — relatório 349583778 ("[CRÉDITO] Créditos
 * Aprovados - consolidado").
 *
 * Sai do objeto personalizado "Crédito" (p44743501_cr_dito), não dos negócios:
 * soma de "Limite de crédito aprovado" e contagem de créditos pela data de
 * entrada em "Crédito aprovado", no mês vigente. Antes o card somava o limite
 * só dos negócios ativados no mês e ficava em "em apuração" (06/11/2026: o
 * relatório dava R$ 13,2M em 6 créditos).
 */
async function creditoAprovado() {
  const p = mesVigente();
  const creditos = await buscarObjetos(
    'p44743501_cr_dito',
    [{ propertyName: 'data_entrada_credito_aprovado', operator: 'BETWEEN', value: p.inicioHora, highValue: p.fimHora }],
    ['limite_de_credito_aprovado', 'data_entrada_credito_aprovado']
  );
  return {
    valor: creditos.reduce((s, c) => s + num(c.properties.limite_de_credito_aprovado), 0),
    quantidade: creditos.length,
  };
}

/**
 * Câmbio do mês — mesma fonte do artefato "Reciprocidade de câmbio": os campos
 * de Informações de Câmbio das empresas no HubSpot. Entram as empresas cujo
 * "Mês de referência" é o mês vigente (ex.: "Novembro/26") e com valor maior
 * que zero, para que números do mês anterior não contem na virada.
 *
 * Volume = soma de "Valor total de câmbio (BRL)"; transações = soma de
 * "Quantidade de operações"; clientes = empresas. A margem não entra: a
 * Karen pediu para não mostrar na TV (10/11/2026).
 */
const MESES_PT = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
async function cambio() {
  const p = mesVigente();
  const rotulo = `${MESES_PT[p.mes - 1]}/${String(p.ano).slice(-2)}`;
  const empresas = await buscarObjetos(
    'companies',
    [
      { propertyName: 'mes_de_referencia', operator: 'EQ', value: rotulo },
      { propertyName: 'valor_total_de_cambio__brl_', operator: 'GT', value: '0' },
    ],
    ['name', 'valor_total_de_cambio__brl_', 'quantidade_de_operacoes', 'mes_de_referencia']
  );
  let volume = 0, transacoes = 0;
  for (const e of empresas) {
    volume += num(e.properties.valor_total_de_cambio__brl_);
    transacoes += num(e.properties.quantidade_de_operacoes);
  }
  return { mesReferencia: rotulo, volume, clientes: empresas.length, transacoes };
}

/**
 * Parceiros — mesma regra do artefato "Painel Parceiros" da Karen.
 *
 * Reserva de lead = negócio do Closing com parceiro (Nome do Finder, ou só o
 * ID do Parceiro), contado pela data de criação. Oportunidade = negócio com
 * parceiro cuja Data da oportunidade (ou Data Oportunidade; sem nenhuma das
 * duas, a data de ativação) cai no mês. Ativação = entrada em "Cliente
 * Ativado" no período. Devolve os números do mês e os três primeiros de cada
 * ranking, no mês e no ano.
 */
const SIGLAS_PARCEIRO = new Set(['xp', 'eqi', 'gf', 'svn', 'gwm', 'm7', 'fcg']);
const chaveParceiro = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
function nomeParceiro(s) {
  return String(s || '').trim().replace(/\s+/g, ' ').split(' ')
    .map((w) => (SIGLAS_PARCEIRO.has(w.toLowerCase().replace(/[()]/g, '')) ? w.toUpperCase() : w))
    .join(' ');
}

async function parceiros() {
  const p = mesVigente();
  const inicioAno = String(emSaoPaulo(p.ano, 0, 1));
  const mesTexto = `${p.ano}-${String(p.mes).padStart(2, '0')}`;
  const noMes = (iso) => {
    const t = Date.parse(iso || '');
    return t >= Number(p.inicioHora) && t <= Number(p.fimHora);
  };
  const dataNoMes = (d) => !!d && String(d).slice(0, 7) === mesTexto; // propriedade `date`
  const temParceiro = (d) => !!(d.properties.nome_do_finder || d.properties.id_do_parceiro);
  const closing = { propertyName: 'pipeline', operator: 'EQ', value: PIPELINES.COMERCIAL };

  // Reservas do ano: com nome do parceiro, e só com o ID (sem nome).
  const camposReserva = ['nome_do_finder', 'id_do_parceiro', 'createdate'];
  const reservasAno = [
    ...(await buscarNegocios([closing,
      { propertyName: 'nome_do_finder', operator: 'HAS_PROPERTY' },
      { propertyName: 'createdate', operator: 'GTE', value: inicioAno }], camposReserva)),
    ...(await buscarNegocios([closing,
      { propertyName: 'nome_do_finder', operator: 'NOT_HAS_PROPERTY' },
      { propertyName: 'id_do_parceiro', operator: 'HAS_PROPERTY' },
      { propertyName: 'createdate', operator: 'GTE', value: inicioAno }], camposReserva)),
  ];
  const reservasMes = reservasAno.filter((d) => noMes(d.properties.createdate));

  // Ativações do ano (o mês sai delas).
  const camposOp = ['nome_do_finder', 'id_do_parceiro', 'data_da_oportunidade', 'data_oportunidade',
    'hs_v2_date_entered_983479988', 'volume_ativado'];
  const ativacoesAno = (await buscarNegocios([closing,
    { propertyName: 'hs_v2_date_entered_983479988', operator: 'GTE', value: inicioAno }], camposOp))
    .filter(temParceiro);
  const ativacoesMes = ativacoesAno.filter((d) => noMes(d.properties.hs_v2_date_entered_983479988));

  // Oportunidades do mês: pelas duas datas de oportunidade e, sem elas, pela ativação.
  const candidatos = {};
  for (const campo of ['data_da_oportunidade', 'data_oportunidade']) {
    const achados = await buscarNegocios([closing,
      { propertyName: campo, operator: 'BETWEEN', value: p.inicioData, highValue: p.fimData }], camposOp);
    for (const d of achados) candidatos[d.id] = d;
  }
  for (const d of ativacoesMes) candidatos[d.id] = d;
  const oportunidades = Object.values(candidatos).filter(temParceiro).filter((d) => {
    const dOp = d.properties.data_da_oportunidade || d.properties.data_oportunidade;
    return dOp ? dataNoMes(dOp) : noMes(d.properties.hs_v2_date_entered_983479988);
  }).length;

  const chaveDe = (d) => chaveParceiro(d.properties.nome_do_finder) || `id:${d.properties.id_do_parceiro}`;
  const top3 = (negocios, comVolume) => {
    const g = {};
    for (const d of negocios) {
      const k = chaveParceiro(d.properties.nome_do_finder);
      if (!k) continue; // sem nome não dá para mostrar no ranking
      g[k] = g[k] || { name: nomeParceiro(d.properties.nome_do_finder), n: 0, volume: 0 };
      g[k].n += 1;
      g[k].volume += num(d.properties.volume_ativado);
    }
    return Object.values(g)
      .sort((a, b) => b.n - a.n || b.volume - a.volume)
      .slice(0, 3)
      .map((x) => (comVolume
        ? { name: x.name, ativacoes: x.n, volume: Math.round(x.volume * 100) / 100 }
        : { name: x.name, reservas: x.n }));
  };

  return {
    reservas: reservasMes.length,
    parceirosReservaram: new Set(reservasMes.map(chaveDe)).size,
    oportunidades,
    reservasMes: top3(reservasMes, false),
    reservasAno: top3(reservasAno, false),
    ativacoesMes: top3(ativacoesMes, true),
    ativacoesAno: top3(ativacoesAno, true),
  };
}

/**
 * Empresa de cada negócio (associação negócio -> empresa, API v4). Devolve
 * { idDoNegocio: idDaEmpresa }. Se a leitura falhar, devolve null e quem
 * chamou usa o nome do negócio no lugar.
 */
async function empresasDosNegocios(ids) {
  const mapa = {};
  for (let i = 0; i < ids.length; i += 100) {
    const lote = ids.slice(i, i + 100);
    let ok = false;
    for (let tentativa = 1; tentativa <= 6; tentativa++) {
      const res = await fetch(`${BASE}/crm/v4/associations/deals/companies/batch/read`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputs: lote.map((id) => ({ id: String(id) })) }),
      });
      if (res.ok) {
        const dados = await res.json();
        for (const r of dados.results || []) {
          const para = (r.to || [])[0];
          if (para) mapa[String(r.from.id)] = String(para.toObjectId);
        }
        ok = true;
        break;
      }
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** (tentativa - 1)));
        continue;
      }
      console.error(`Aviso: associações negócio->empresa recusadas (HubSpot ${res.status}); uso o nome do negócio.`);
      return null;
    }
    if (!ok) return null;
  }
  return mapa;
}

// Nome do negócio como chave do cliente quando não há empresa associada:
// " HOMENOW- " e "HOMENOW" viram a mesma coisa.
const chaveNome = (n) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

/**
 * Frete — a meta tem duas partes (Karen, 29/11/2026):
 *  - containers embarcados no mês: soma de "Quantidade de container" dos
 *    negócios com embarque confirmado no mês (negócio sem o campo conta 1);
 *  - clientes novos: empresas que embarcaram no mês e nunca tinham embarcado
 *    antes do mês.
 *
 * O mês é o do relatório 168980717 ("Negócios com Embarques Confirmados -
 * mês"): pipeline Frete, etapa Embarque confirmado, recorte por closedate
 * (com createdate o painel mostrava 12 onde o relatório mostrava 14).
 *
 * "Já embarcou antes" vale para qualquer negócio do pipeline Frete que está na
 * etapa de embarque com closedate antes do mês, ou que entrou nessa etapa antes
 * do mês e depois mudou de etapa. O cliente é a empresa associada ao negócio;
 * sem empresa, o nome do negócio.
 */
async function frete() {
  const p = mesVigente();
  const props = ['dealname', 'closedate', 'quantidade_de_container', 'hs_v2_date_entered_' + STAGE_EMBARQUE];
  const doMes = await buscarNegocios(
    [
      { propertyName: 'pipeline', operator: 'IN', values: [PIPELINES.FRETE] },
      { propertyName: 'dealstage', operator: 'IN', values: [STAGE_EMBARQUE] },
      { propertyName: 'closedate', operator: 'BETWEEN', value: p.inicioHora, highValue: p.fimHora },
    ],
    props
  );
  const antesNaEtapa = await buscarNegocios(
    [
      { propertyName: 'pipeline', operator: 'IN', values: [PIPELINES.FRETE] },
      { propertyName: 'dealstage', operator: 'IN', values: [STAGE_EMBARQUE] },
      { propertyName: 'closedate', operator: 'LT', value: p.inicioHora },
    ],
    props
  );
  const antesPassaram = await buscarNegocios(
    [
      { propertyName: 'pipeline', operator: 'IN', values: [PIPELINES.FRETE] },
      { propertyName: 'hs_v2_date_entered_' + STAGE_EMBARQUE, operator: 'LT', value: p.inicioHora },
    ],
    props
  );
  const antes = [...antesNaEtapa, ...antesPassaram];

  const containers = doMes.reduce((s, d) => s + (num(d.properties.quantidade_de_container) || 1), 0);

  const empresas = await empresasDosNegocios([...doMes, ...antes].map((d) => d.id));
  const cliente = (d) => (empresas && empresas[String(d.id)]) || 'nome:' + chaveNome(d.properties.dealname);
  const jaEmbarcou = new Set(antes.map(cliente));
  const novos = new Map();
  for (const d of doMes) {
    const c = cliente(d);
    if (!jaEmbarcou.has(c) && !novos.has(c)) novos.set(c, String(d.properties.dealname || '').trim());
  }

  return {
    embarques: doMes.length,
    containers,
    clientesNovos: novos.size,
    clientesNovosNomes: [...novos.values()],
  };
}

/* --------------------------------------------------------------------- */

async function main() {
  const p = mesVigente();

  // Uma consulta de cada vez. Em paralelo, as seis estouravam o limite por
  // segundo da API de busca e alguem levava 429. O trabalho todo leva poucos
  // segundos de qualquer forma.
  const ativados = await ativacoes();
  let destaques = null;
  try {
    destaques = await destaquesDeAtivacao();
  } catch (e) {
    console.error('Aviso: não consegui ler as ativações para os destaques:', e.message);
  }
  const closing = await forecastingClosing();
  const farmer = await forecastingFarmer();
  const farmingParcerias = await parceriasFarming();
  const retg = await retargeting();
  const frt = await frete();
  // Se o token não puder ler o objeto Crédito, o resto do painel segue
  // atualizando; só o card de crédito fica como estava.
  let parc = null;
  try {
    parc = await parceiros();
  } catch (e) {
    console.error('Aviso: não consegui ler os números de parceiros:', e.message);
  }
  let cbo = null;
  try {
    cbo = await cambio();
  } catch (e) {
    console.error('Aviso: não consegui ler os números de câmbio:', e.message);
  }
  let credito = null;
  try {
    credito = await creditoAprovado();
  } catch (e) {
    console.error('Aviso: não consegui ler os créditos aprovados:', e.message);
  }

  // Resumo no log da rotina. Sem isto, uma consulta que volta vazia so
  // aparece quando alguem nota a coluna sumida na TV.
  console.error(`[${p.ano}-${String(p.mes).padStart(2,"0")}] ativacoes=${ativados.clientesAtivados} destaques=${destaques ? destaques.length : 'falhou'} ` +
    `closing=${closing.top3.length} farmer=${Object.entries(farmer).map(([k,v])=>k+":"+v.length).join(",")} ` +
    `parcerias=${farmingParcerias.length} retargeting=${retg.length} frete=${frt.containers}cont/${frt.clientesNovos}novos ` +
    `credito=${credito ? credito.quantidade + ':' + credito.valor : 'falhou'} ` +
    `parceiros=${parc ? parc.reservas + '/' + parc.oportunidades : 'falhou'} ` +
    `cambio=${cbo ? cbo.clientes + ':' + Math.round(cbo.volume) : 'falhou'}`);

  console.log(JSON.stringify({
    geradoEm: new Date().toISOString(),
    periodo: `${p.ano}-${String(p.mes).padStart(2, '0')}`,
    ativados,
    destaques,
    pipeline: closing,
    forecastingFarmer: farmer,
    parcerias: { farming: farmingParcerias },
    retargeting: retg,
    frete: frt,
    creditoAprovado: credito,
    parceiros: parc,
    cambio: cbo,
  }, null, 2));
}

main().catch((e) => {
  console.error('Erro ao buscar dados do HubSpot:', e.message);
  process.exit(1);
});
