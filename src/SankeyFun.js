import * as d3 from "d3";
import * as d3Sankey from "d3-sankey";
import './index.css';
import { graphviz } from "d3-graphviz";

// Функция проверки, является ли массив пустым
function isEmpty(obj) {
  for (var prop in obj) {
      if (obj.hasOwnProperty(prop)) {
        return false;
      }
  }
  return true;
}

// =====================================================================
// ЗАГЛУШКИ ДЛИТЕЛЬНОСТЕЙ (пока без eventlog — фиксированные данные)
// Время везде в минутах. Чтобы подставить реальные данные, достаточно
// заменить getNodeStats / getLinkStats / getDistribution.
// =====================================================================
const NODE_AVG_RANGE = [30, 90]; // диапазон средних длительностей событий, мин
const LINK_AVG_RANGE = [25, 60]; // диапазон средних длительностей переходов, мин

// Явные значения (необязательно): ключ — название события -> { min, avg, max, distribution? }
// distribution — массив [{ t, v }] (t — длительность, v — доля объектов)
const STUB_NODE_OVERRIDES = {
  // 'place_order': { min: 10, avg: 45, max: 120 },
};
const STUB_LINK_OVERRIDES = {
  // 'place_order -> pay_order': { min: 5, avg: 20, max: 60 },
};

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round1 = (x) => Math.round(x * 10) / 10;

function makeStats(key, range, overrides) {
  if (overrides[key]) return overrides[key];
  const r = mulberry32(hashStr(key));
  const avg = round1(range[0] + r() * (range[1] - range[0]));
  const min = round1(avg * (0.25 + r() * 0.25));
  const max = round1(avg * (1.8 + r() * 1.7));
  return { min, avg, max };
}

const statsCache = new Map();
function getNodeStats(key) {
  const k = 'n:' + key;
  if (!statsCache.has(k)) statsCache.set(k, makeStats(key, NODE_AVG_RANGE, STUB_NODE_OVERRIDES));
  return statsCache.get(k);
}
function getLinkStats(srcKey, tgtKey) {
  const key = `${srcKey} -> ${tgtKey}`;
  const k = 'l:' + key;
  if (!statsCache.has(k)) statsCache.set(k, makeStats(key, LINK_AVG_RANGE, STUB_LINK_OVERRIDES));
  return statsCache.get(k);
}

// Распределение длительностей по объектам: beta-распределение на [min, max]
// со средним, равным avg. Возвращает [{ t, v }].
function getDistribution(key, stats, points = 40) {
  if (stats.distribution) return stats.distribution;
  const { min, avg, max } = stats;
  const m = Math.min(0.85, Math.max(0.15, (avg - min) / (max - min)));
  const kappa = 8;
  const a = m * kappa, b = (1 - m) * kappa;
  const out = [];
  for (let i = 0; i < points; i++) {
    const x = (i + 0.5) / points;
    out.push({ t: min + x * (max - min), v: Math.pow(x, a - 1) * Math.pow(1 - x, b - 1) });
  }
  return out;
}

function fmtDur(minutes) {
  if (minutes < 1) return Math.round(minutes * 60) + ' s';
  if (minutes < 60) return round1(minutes) + ' min';
  const total = Math.round(minutes);
  if (total < 1440) {
    const h = Math.floor(total / 60), mm = total % 60;
    return mm ? `${h} h ${mm} min` : `${h} h`;
  }
  const d = Math.floor(total / 1440), h = Math.round((total % 1440) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

// Разбор id вершины: событие, тип объекта, "основная" ли вершина.
// col*, pas*, pass_* — служебные вершины, длительности у них нет.
function nodeBaseInfo(id) {
  const s = String(id).replace(/🔁/g, '');
  if (/^col/.test(s) || s.includes('pas')) return null;
  const parts = s.replace(/^[123]\./, '').split(' ').filter(Boolean);
  if (parts.length < 2) return null;
  const event = parts[0];
  const objType = parts[1].split('_')[0];
  // Длительность принадлежит событию и одинакова для всех типов объектов в нём
  const key = event;
  return { event, objType, key, isMain: String(id) === `${event} ${objType}` };
}

// Переставляет вершины по оси X пропорционально времени.
// Самая короткая вершина получает ширину nodeWidth, остальные — пропорционально.
// Расстояние между колонками = средняя длительность потоков между ними.
function applyTimeLayout(nodes, links, { nodeWidth, marginLeft, marginRight }) {
  nodes.forEach((n) => {
    n.base = nodeBaseInfo(n.id);
    n.duration = n.base ? getNodeStats(n.base.key) : null;
  });
  links.forEach((l) => {
    const sb = l.source.base, tb = l.target.base;
    l.duration = sb && tb ? getLinkStats(sb.key, tb.key) : null;
  });

  const avgs = nodes.filter((n) => n.duration).map((n) => n.duration.avg);
  const minAvg = avgs.length ? Math.min(...avgs) : 1;
  const pxPerMin = nodeWidth / minAvg;

  const layerCount = d3.max(nodes, (n) => n.layer) + 1;
  const layerW = Array(layerCount).fill(nodeWidth);
  nodes.forEach((n) => {
    n.wPx = n.duration ? n.duration.avg * pxPerMin : nodeWidth;
    layerW[n.layer] = Math.max(layerW[n.layer], n.wPx);
  });

  const gapSum = Array(layerCount).fill(0);
  const gapCnt = Array(layerCount).fill(0);
  links.forEach((l) => {
    if (l.duration && l.target.layer === l.source.layer + 1) {
      gapSum[l.source.layer] += l.duration.avg;
      gapCnt[l.source.layer] += 1;
    }
  });
  const linkAvgs = links.filter((l) => l.duration).map((l) => l.duration.avg);
  const fallbackGapMin = linkAvgs.length ? d3.mean(linkAvgs) : (nodeWidth * 0.5) / pxPerMin;
  const gapMin = gapSum.map((sum, k) => (gapCnt[k] ? sum / gapCnt[k] : fallbackGapMin));
  const gapPx = gapMin.map((g) => g * pxPerMin);

  const layerX = [];
  let x = marginLeft;
  for (let k = 0; k < layerCount; k++) {
    layerX.push(x);
    x += layerW[k] + (k < layerCount - 1 ? gapPx[k] : 0);
  }
  nodes.forEach((n) => {
    n.x0 = layerX[n.layer];
    n.x1 = n.x0 + n.wPx;
  });

  const totalWidth = x + marginRight;
  const totalMin = (x - marginLeft) / pxPerMin;
  return { pxPerMin, layerX, layerW, gapPx, gapMin, totalWidth, totalMin, layerCount };
}

// =====================================================================
// ОБЪЕКТЫ ВЕРШИН И СВЯЗИ МЕЖДУ ОБЪЕКТАМИ
// Если в SankeyFun передан objectData вида
//   { nodeObjects: { 'place_order order': ['o1','o2',...], ... },   // id вершины -> id объектов
//     relations:   [ ['o1','i5'], ['o1','i6'], ... ] }               // пары связанных объектов
// используются реальные данные. Иначе — детерминированная заглушка
// (id вида o12 / i7 / p3, число id в вершине = число объектов в вершине).
// =====================================================================
function makeTypePrefixes(types) {
  const used = new Set();
  const out = {};
  types.forEach((t) => {
    let len = 1;
    let p = t.slice(0, len);
    while (used.has(p) && len < t.length) { len++; p = t.slice(0, len); }
    used.add(p);
    out[t] = p;
  });
  return out;
}

function buildObjectModel(mainNodes, counts, external) {
  const nodeIds = new Map();
  const adj = new Map();
  const link = (a, b) => {
    if (a === b) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b);
    adj.get(b).add(a);
  };

  if (external && external.nodeObjects) {
    mainNodes.forEach((n) => {
      const ids = external.nodeObjects[n.id] || external.nodeObjects[`${n.base.event} ${n.base.objType}`] || [];
      nodeIds.set(n.id, ids.map(String));
    });
    (external.relations || []).forEach(([a, b]) => link(String(a), String(b)));
  } else {
    const types = Array.from(new Set(mainNodes.map((n) => n.base.objType)));
    const pref = makeTypePrefixes(types);
    const U = {};
    types.forEach((t) => { U[t] = 0; });
    mainNodes.forEach((n) => { U[n.base.objType] = Math.max(U[n.base.objType], counts.get(n.id) || 0); });

    mainNodes.forEach((n) => {
      const t = n.base.objType;
      const c = counts.get(n.id) || 0;
      const rnd = mulberry32(hashStr('ids:' + n.id));
      const pool = Array.from({ length: U[t] }, (_, i) => i + 1);
      for (let i = 0; i < c; i++) {
        const j = i + Math.floor(rnd() * (pool.length - i));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      nodeIds.set(n.id, pool.slice(0, c).sort((x, y) => x - y).map((x) => pref[t] + x));
    });

    const rnd = mulberry32(hashStr('relations'));
    types.forEach((t) => {
      const others = types.filter((o) => o !== t);
      const targets = others.length ? others : [t];
      for (let i = 1; i <= U[t]; i++) {
        const k = 1 + Math.floor(rnd() * 4);
        for (let j = 0; j < k; j++) {
          const o = targets[Math.floor(rnd() * targets.length)];
          if (!U[o]) continue;
          link(pref[t] + i, pref[o] + (1 + Math.floor(rnd() * U[o])));
        }
      }
    });
  }

  return {
    nodeIds,
    degree: (id) => (adj.has(id) ? adj.get(id).size : 0),
    // Число связей объекта только с объектами из заданного множества (например, участвующими в одном событии)
    neighbors: (id) => adj.get(id) || new Set(),
    degreeIn: (id, scope) => {
      const nb = adj.get(id);
      if (!nb) return 0;
      if (!scope) return nb.size;
      let c = 0;
      nb.forEach((o) => { if (scope.has(o)) c++; });
      return c;
    },
    related: (id) => {
      const set = new Set(adj.get(id) || []);
      set.add(id);
      return set;
    }
  };
}

// ---------------------------------------------------------------------
// ПАНЕЛЬ АТРИБУТОВ СВЕРХУ (справа от флажка «display o2o-relations») и ПОДПИСЬ НАД ФИЛЬТРОМ
// ---------------------------------------------------------------------
const O2O_PANEL = {
  top: 4,          // отступ панели от верха окна, px
  height: 130,      // высота панели, px (около 5 строк объектов; остальные — прокруткой); панель не должна заходить на вершины
  font: 11,        // шрифт карточек, px
  focusFont: 13,
  maxCards: 60,    // сколько строк максимум выводить (остальные сворачиваются в «+N more»)
  indent: 10       // сдвиг вправо на каждый уровень вложенности, px
};
// Иерархия вложенности в панели: первый тип — верхний уровень, каждый следующий вложен в предыдущий
// (package → order → item). Типы, которых нет в списке, считаются самым нижним уровнем.
const O2O_TYPE_ORDER = ['package', 'order', 'item'];
const O2O_LINKS_LABEL = 'Number of o2o-connections\nper object'; // подпись над выпадающим списком; \n — перенос строки
const O2O_TYPE_COLORS = { item: '#ff99cc', order: '#ffd700', package: '#808080' };

// Показывать ли списки id и фильтры над событиями (состояние переживает перерисовку диаграммы)
let o2oVisible = true;
// Фильтры, страницы списков и зафиксированный (кликом) id переживают перерисовку диаграммы
const o2oPersist = { degree: new Map(), search: new Map(), page: new Map(), sel: null };

// Реальные списки объектов из eventlog (строки CSV: item;source;target;cycle_1;order;package).
// Колонка `item` — id объекта (товара, заказа или упаковки; id у разных типов не пересекаются).
// Вершина «событие тип» (например 'pick_item order') содержит id из строк, где она source или target.
// Связи: у строк товаров заполнены order и package -> item–order, item–package,
// а order–package связаны через общие товары (так же, как в фильтрах на странице).
// Объекты одного типа связаны, если у них общий «родитель»: товары одного заказа,
// заказы одной упаковки, упаковки одного заказа.
// Возвращает { nodeObjects, relations } или null, если eventlog ещё не загружен.
function objectDataFromEventlog(eventlog) {
  if (!Array.isArray(eventlog) || !eventlog.length) return null;

  const isMainId = (s) => {
    if (typeof s !== 'string' || s.includes('🔁') || s.includes('pas')) return false;
    const parts = s.split(' ');
    return parts.length === 2 && !parts[1].includes('_');
  };
  const has = (v) => v !== null && v !== undefined && v !== '';

  const nodeSets = {};
  const pairs = new Set();
  const addPair = (a, b) => pairs.add(a < b ? a + '|' + b : b + '|' + a);
  const orderPackages = new Map();   // order -> Set(package)
  const orderItems = new Map();      // order -> Set(item)
  const packageOrders = new Map();   // package -> Set(order)
  const addTo = (map, key, v) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(v); };

  eventlog.forEach((row) => {
    if (!row || !has(row.item)) return;
    const id = String(row.item);
    [row.source, row.target].forEach((nodeId) => {
      if (isMainId(nodeId)) (nodeSets[nodeId] || (nodeSets[nodeId] = new Set())).add(id);
    });
    const ord = has(row.order) ? String(row.order) : null;
    const pkg = has(row.package) ? String(row.package) : null;
    if (ord) addPair(id, ord);
    if (pkg) addPair(id, pkg);
    if (ord) addTo(orderItems, ord, id);
    if (ord && pkg) {
      addTo(orderPackages, ord, pkg);
      addTo(packageOrders, pkg, ord);
    }
  });
  orderPackages.forEach((pkgs, ord) => pkgs.forEach((pkg) => addPair(ord, pkg)));

  // Объекты одного типа: товары одного заказа, заказы одной упаковки, упаковки одного заказа
  const linkAll = (set) => {
    const arr = Array.from(set);
    for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) addPair(arr[i], arr[j]);
  };
  orderItems.forEach(linkAll);
  packageOrders.forEach(linkAll);
  orderPackages.forEach(linkAll);

  const nodeObjects = {};
  Object.keys(nodeSets).forEach((k) => {
    nodeObjects[k] = Array.from(nodeSets[k]).sort((a, b) => (+a - +b) || a.localeCompare(b));
  });
  return { nodeObjects, relations: Array.from(pairs, (p) => p.split('|')) };
}

// =====================================================================
// МИНИ-ДИАГРАММА СВЯЗЕЙ ОБЪЕКТОВ (круговая, объекты сгруппированы по типам)
// Рядом с мини-картой/DFG. Кнопка в углу раскрывает её на левую половину экрана.
// Наведение/клик по id на основной диаграмме подсвечивает ВСЕ связи объекта
// (за весь процесс, а не только в рамках события); в раскрытом виде у подсвеченных
// объектов выводятся атрибуты. Атрибуты берутся из objectData.attributes:
//   { 'o1': { price: 120, status: 'paid' }, ... }   (или [['price',120], ...])
// Если их нет — детерминированная заглушка по типу объекта.
// =====================================================================
// ---------------------------------------------------------------------
// РАЗМЕРЫ МИНИ-ДИАГРАММЫ СВЯЗЕЙ (все значения в пикселях, если не указано иное)
// ---------------------------------------------------------------------
// Мини-вид (рядом с мини-картой)
const CHORD_MINI = {
  left: 570,        // отступ слева
  top: 3,          // отступ сверху
  size: 135,        // сторона квадрата с диаграммой (круг + колонки подписей по бокам)
  width: 230,
  labelCol: 10,     // ширина колонки подписей id слева и справа от круга (чем больше — тем меньше круг)
  font: 9,          // шрифт подписей id
  legendFont: 9,    // шрифт легенды типов (стоит прямо под кругом)
  legendBand: 30    // высота полосы под кругом, зарезервированной под легенду (подписи id её не занимают)
};
// Раскрытый вид (левая часть экрана)
const CHORD_BIG = {
  widthVw: 50,        // ширина в % ширины окна (и на столько же сдвигается основная диаграмма)
  labelColFrac: 0.19, // доля ширины под колонку подписей с каждой стороны (меньше — круг больше, подписи уже)
  topReserve: 84,     // отступ сверху/снизу под карточку выбранного объекта; уменьшите, чтобы увеличить круг по высоте
  idFont: 15,         // шрифт id объекта
  font: 13,           // шрифт атрибутов, карточки и подписей
  legendFont: 13,     // шрифт легенды типов
  maxAttrLines: 3     // сколько атрибутов показывать под id (при нехватке места сокращается автоматически)
};
let chordExpanded = false; // состояние переживает перерисовку диаграммы

// ---------------------------------------------------------------------
// ЗАГЛУШКИ АТРИБУТОВ ОБЪЕКТОВ (реальных данных пока нет)
// Значения детерминированы по id: у одного и того же объекта они всегда одинаковые.
// Реальные данные передавайте в objectData.attributes — заглушки тогда не используются.
// Чтобы изменить набор или порядок атрибутов, правьте генераторы ATTR_GEN ниже.
// ---------------------------------------------------------------------
const ATTR_PICK = (r, arr) => arr[Math.floor(r() * arr.length)];
const ATTR_MONEY = (v) => '$' + v.toFixed(2);
const ATTR_DATE = (r) => new Date(Date.UTC(2026, 0, 1) + Math.floor(r() * 300) * 864e5).toISOString().slice(0, 10);

// Каталог товаров: [наименование, категория, [мин. цена, макс. цена], [мин. вес, макс. вес]]
const ITEM_CATALOG = [
  ['Wireless Mouse', 'Electronics', [15, 60], [0.1, 0.3]],
  ['USB-C Cable', 'Electronics', [5, 25], [0.05, 0.2]],
  ['Bluetooth Speaker', 'Electronics', [25, 140], [0.3, 1.2]],
  ['Desk Lamp', 'Home', [20, 80], [0.8, 2.5]],
  ['Coffee Mug', 'Kitchen', [6, 20], [0.3, 0.6]],
  ['Cast Iron Pan', 'Kitchen', [25, 90], [1.5, 3.5]],
  ['Running Shoes', 'Clothing', [45, 150], [0.6, 1.2]],
  ['Winter Jacket', 'Clothing', [70, 250], [0.9, 2.0]],
  ['Notebook A5', 'Stationery', [2, 10], [0.1, 0.4]],
  ['Backpack', 'Accessories', [30, 120], [0.5, 1.5]],
  ['Garden Hose', 'Garden', [15, 50], [1.0, 3.0]],
  ['Yoga Mat', 'Sports', [15, 55], [0.8, 1.8]],
  ['Board Game', 'Toys', [15, 60], [0.5, 1.5]]
];
const CUSTOMER_NAMES = ['Anna Petrova', 'John Smith', 'Maria Garcia', 'Li Wei', 'Tomas Kazlauskas', 'Elena Novak',
  'David Miller', 'Sofia Rossi', 'Ahmed Hassan', 'Olga Ivanova', 'Peter Jensen', 'Laura Schmidt'];
const MANAGER_NAMES = ['Daniel Brown', 'Irina Volkova', 'Marek Kowalski', 'Emma Wilson', 'Jonas Petrauskas', 'Nina Lopez'];

const ATTR_GEN = {
  // Товар: наименование, категория, цена, вес, статус
  item: (r) => {
    const [name, category, [p0, p1], [w0, w1]] = ATTR_PICK(r, ITEM_CATALOG);
    return [
      ['name', name],
      ['category', category],
      ['price', ATTR_MONEY(p0 + r() * (p1 - p0))],
      ['weight', round1(w0 + r() * (w1 - w0)) + ' kg'],
      ['status', ATTR_PICK(r, ['in stock', 'reserved', 'shipped'])]
    ];
  },
  // Заказ: клиент (имя + id), статус, сумма, способ оплаты, дата создания, менеджер
  order: (r) => {
    const cust = ATTR_PICK(r, CUSTOMER_NAMES);
    return [
      ['customer', `${cust} (C-${1000 + (hashStr('cust:' + cust) % 9000)})`],
      ['status', ATTR_PICK(r, ['new', 'paid', 'sent', 'closed', 'cancelled'])],
      ['total', ATTR_MONEY(20 + r() * 1980)],
      ['payment', ATTR_PICK(r, ['Card', 'Bank transfer', 'Cash on delivery', 'PayPal'])],
      ['created', ATTR_DATE(r)],
      ['manager', ATTR_PICK(r, MANAGER_NAMES)]
    ];
  },
  // Посылка: трек-номер, способ доставки, статус, вес, склад отправки, дата отправки
  package: (r) => [
    ['tracking', 'TRK' + String(Math.floor(r() * 1e9)).padStart(9, '0')],
    ['delivery', ATTR_PICK(r, ['Courier', 'Post', 'Pickup point', 'Express'])],
    ['status', ATTR_PICK(r, ['packed', 'sent', 'delivered', 'returned'])],
    ['weight', round1(0.5 + r() * 29.5) + ' kg'],
    ['from', ATTR_PICK(r, ['WH Vilnius', 'WH Kaunas', 'WH Riga', 'WH Tallinn'])],
    ['shipped', ATTR_DATE(r)]
  ]
};
// Для типов без генератора (если появятся другие типы объектов)
const ATTR_GEN_DEFAULT = (r) => [['status', ATTR_PICK(r, ['new', 'active', 'done'])], ['value', Math.round(1 + r() * 99)]];

function getObjectAttributes(id, type, external) {
  if (external && external.attributes && external.attributes[id]) {
    const a = external.attributes[id];
    return Array.isArray(a) ? a : Object.entries(a);
  }
  return (ATTR_GEN[type] || ATTR_GEN_DEFAULT)(mulberry32(hashStr('attr:' + id)));
}

function createChordDiagram({ objects, edges, getAttrs, onHover, onClick, shiftTarget }) {
  document.querySelectorAll('.chord-container').forEach((el) => el.remove());
  if (window.__chordResize) window.removeEventListener('resize', window.__chordResize);
  if (!objects.length) return null;

  const R = 200;            // радиус круга во внутренних единицах (на экране масштабируется)
  const RING_OUT = R + 12;  // внешний край цветной дуги типа
  const types = Array.from(new Set(objects.map((o) => o.type))).sort();
  // Цвета как на основной диаграмме: вершины/дуги — цвета вершин, связи — цвета циклов того же типа
  const NODE_BASE = { item: '#ff99cc', order: '#ffd700', package: '#808080' };
  const LINK_BASE = { item: '#d91c61', order: '#cc6600', package: '#808080' };
  const nodeColor = {}, linkColor = {};
  types.forEach((t, i) => {
    const c = d3.schemeTableau10[i % 10];
    nodeColor[t] = NODE_BASE[t] || c;
    linkColor[t] = LINK_BASE[t] || d3.color(c).darker(0.7).formatHex();
  });
  const typeOf = new Map(objects.map((o) => [o.id, o.type]));
  const natural = (a, b) => (+a.id.replace(/\D/g, '') - +b.id.replace(/\D/g, '')) || a.id.localeCompare(b.id);

  // ---- Геометрия: кластер по типам, связи — пучки (edge bundling) ----
  const hier = d3.hierarchy({
    name: 'root',
    children: types.map((t) => ({
      name: t,
      children: objects.filter((o) => o.type === t).sort(natural).map((o) => ({ name: o.id, id: o.id, type: t }))
    }))
  });
  d3.cluster().size([2 * Math.PI, R]).separation((a, b) => (a.parent === b.parent ? 1 : 2.5))(hier);
  const leaves = hier.leaves();
  const leafById = new Map(leaves.map((l) => [l.data.id, l]));
  const step = d3.min(leaves.slice(1).map((l, i) => l.x - leaves[i].x).filter((d) => d > 1e-9)) || 0.1;
  const px = (l, r = R) => r * Math.sin(l.x), py = (l, r = R) => -r * Math.cos(l.x);

  const line = d3.lineRadial().curve(d3.curveBundle.beta(0.85)).radius((d) => d.y).angle((d) => d.x);
  const E = [];
  const incident = new Map();
  edges.forEach(([a, b]) => {
    const la = leafById.get(a), lb = leafById.get(b);
    if (!la || !lb) return;
    const i = E.length;
    E.push({ a, b, d: line(la.path(lb)) });
    [a, b].forEach((k) => { if (!incident.has(k)) incident.set(k, []); incident.get(k).push(i); });
  });
  const baseOp = Math.max(0.04, Math.min(0.45, 12 / Math.sqrt(Math.max(1, E.length))));
  const neighborsOf = (id) => (incident.get(id) || []).map((i) => (E[i].a === id ? E[i].b : E[i].a));

  // ---- DOM ----
  const box = document.createElement('div');
  box.className = 'chord-container';
  Object.assign(box.style, {
    position: 'fixed', zIndex: '1200', background: '#fff', border: '1px solid #ccc',
    boxSizing: 'border-box', overflow: 'hidden', fontFamily: 'sans-serif'
  });
  document.body.appendChild(box);

  const svg = d3.select(box).append('svg').style('display', 'block');
  const arcG = svg.append('g');
  const baseG = svg.append('g').attr('fill', 'none');
  const hlG = svg.append('g').attr('fill', 'none');
  const nodeG = svg.append('g');
  const labelG = svg.append('g').style('pointer-events', 'none').attr('font-family', 'sans-serif');

  // Дуги типов
  types.forEach((t) => {
    const ls = leaves.filter((l) => l.data.type === t);
    if (!ls.length) return;
    arcG.append('path')
      .attr('d', d3.arc().innerRadius(R + 4).outerRadius(RING_OUT)
        .startAngle(d3.min(ls, (l) => l.x) - step / 2).endAngle(d3.max(ls, (l) => l.x) + step / 2)())
      .attr('fill', nodeColor[t]).append('title').text(`${t}: ${ls.length}`);
  });

  // Толщины линий и размеры точек задаются в пикселях экрана (не зависят от масштаба круга)
  baseG.selectAll('path').data(E).join('path')
    .attr('d', (e) => e.d).attr('stroke', (e) => linkColor[typeOf.get(e.a)])
    .attr('stroke-opacity', baseOp).style('vector-effect', 'non-scaling-stroke');

  const nodes = nodeG.selectAll('circle').data(leaves).join('circle')
    .attr('cx', (l) => px(l)).attr('cy', (l) => py(l))
    .attr('fill', (l) => nodeColor[l.data.type])
    .attr('stroke', 'transparent').style('vector-effect', 'non-scaling-stroke').style('cursor', 'pointer')
    .on('mouseenter', (ev, l) => onHover && onHover(l.data.id))
    .on('mouseleave', () => onHover && onHover(null))
    .on('click', (ev, l) => { ev.stopPropagation(); onClick && onClick(l.data.id); });
  nodes.append('title').text((l) => `${l.data.id} (${l.data.type})`);

  // HTML-оверлеи: кнопка раскрытия, легенда типов, карточка выбранного объекта
  const btn = document.createElement('button');
  Object.assign(btn.style, {
    position: 'absolute', top: '3px', right: '3px', width: '20px', height: '20px', padding: '0',
    lineHeight: '16px', fontSize: '13px', cursor: 'pointer', background: '#eee',
    border: '1px solid #ccc', borderRadius: '3px', zIndex: '2'
  });
  btn.addEventListener('click', () => { chordExpanded = !chordExpanded; applyLayout(); });
  box.appendChild(btn);

  // Легенда: цвет — тип объектов (видна и в мини-, и в раскрытом виде)
  const legend = document.createElement('div');
  Object.assign(legend.style, {
    position: 'absolute', left: '-20px', bottom: '3px', display: 'flex', flexDirection: 'column',
    alignItems: 'flex-start', gap: '1px', boxSizing: 'border-box', pointerEvents: 'none', lineHeight: '0.2'
  });
  types.forEach((t) => {
    const row = document.createElement('span');
    row.style.whiteSpace = 'nowrap';
    const sw = document.createElement('span');
    Object.assign(sw.style, { display: 'inline-block', width: '9px', height: '9px', marginRight: '4px', background: nodeColor[t], border: '1px solid rgba(0,0,0,0.25)' });
    row.appendChild(sw);
    row.appendChild(document.createTextNode(t));
    legend.appendChild(row);
  });
  box.appendChild(legend);

  const info = document.createElement('div');
  Object.assign(info.style, {
    position: 'absolute', left: '38px', top: '36px', lineHeight: '1.3',
    pointerEvents: 'none', maxWidth: '60%'
  });
  box.appendChild(info);

  // ---- Макет (пересчитывается при раскрытии и изменении окна) ----
  let lay = null;
  let cur = null;
  let related = new Set();
  let visible = true;

  const nodeR = (kind) => {
    const big = lay.big;
    const v = { base: big ? 2.6 : 1.6, rel: big ? 4 : 2.6, focus: big ? 6 : 3.8 };
    return v[kind] / lay.s;
  };

  function renderNodes() {
    nodes.attr('stroke-width', 6);
    if (!cur) {
      nodes.attr('opacity', 1).attr('r', nodeR('base'));
    } else {
      nodes.attr('opacity', (l) => (related.has(l.data.id) ? 1 : 0.2))
        .attr('r', (l) => (l.data.id === cur ? nodeR('focus') : related.has(l.data.id) ? nodeR('rel') : nodeR('base')));
    }
  }

  function renderLinks() {
    const big = lay.big;
    baseG.selectAll('path').attr('stroke-width', big ? 1 : 0.8);
    hlG.selectAll('path').attr('stroke-width', big ? 1.8 : 1.3);
  }

  // Подписи: горизонтальные, в двух колонках по бокам круга, с линиями-выносками.
  // Вертикальные позиции разводятся так, чтобы подписи не налезали друг на друга.
  function renderLabels() {
    labelG.selectAll('*').remove();
    if (!cur || !related.size) return;
    const { s, big, labelCol, yMin, yMax } = lay;
    labelG.attr('transform', `scale(${1 / s})`);
    const font = big ? CHORD_BIG.font : CHORD_MINI.font;
    const lh = font * 1.25, gap = 4;
    const colX = s * RING_OUT + 14;
    const maxChars = Math.max(6, Math.floor((labelCol - 22) / (font * 0.52)));
    const clip = (t) => (t.length > maxChars ? t.slice(0, maxChars - 1) + '…' : t);
    const focusX = leafById.get(cur).x;
    const angDist = (a) => { const d = Math.abs(a - focusX); return Math.min(d, 2 * Math.PI - d); };

    const all = Array.from(related).map((id) => {
      const l = leafById.get(id);
      return {
        id, right: Math.sin(l.x) >= 0, prio: id === cur ? -1 : angDist(l.x),
        nx: s * RING_OUT * Math.sin(l.x), ny: -s * RING_OUT * Math.cos(l.x), ty: -s * R * Math.cos(l.x)
      };
    });

    [true, false].forEach((isRight) => {
      const side = all.filter((c) => c.right === isRight).sort((a, b) => a.prio - b.prio);
      if (!side.length) return;
      const range = yMax - yMin;
      let k = big ? 1 + CHORD_BIG.maxAttrLines : 1; // строк на объект: id + атрибуты
      while (k > 1 && side.length * (k * lh + gap) > range) k--;
      const cap = Math.max(1, Math.floor(range / (k * lh + gap)));
      let chosen = side, hidden = 0;
      if (side.length > cap) {
        chosen = side.slice(0, Math.max(1, cap - 1));
        hidden = side.length - chosen.length;
      }
      const bh = k * lh;
      chosen.sort((a, b) => a.ty - b.ty);
      let prev = -Infinity;
      chosen.forEach((c) => { c.y = Math.max(c.ty - lh / 2, prev + bh + gap, yMin); prev = c.y; });
      let lim = yMax - bh - (hidden ? lh + 2 : 0);
      for (let i = chosen.length - 1; i >= 0; i--) { chosen[i].y = Math.min(chosen[i].y, lim); lim = chosen[i].y - bh - gap; }

      const sgn = isRight ? 1 : -1;
      const anchor = isRight ? 'start' : 'end';
      chosen.forEach((c) => {
        const isFocus = c.id === cur;
        labelG.append('line')
          .attr('x1', c.nx).attr('y1', c.ny).attr('x2', sgn * (colX - 3)).attr('y2', c.y + lh / 2)
          .attr('stroke', isFocus ? '#c00' : '#999').attr('stroke-width', isFocus ? 1 : 0.7);
        labelG.append('text').attr('x', sgn * colX).attr('y', c.y + lh / 2).attr('dy', '0.34em')
          .attr('text-anchor', anchor).attr('font-size', big ? CHORD_BIG.idFont : font).attr('font-weight', 'bold')
          .attr('fill', isFocus ? '#c00' : '#222').text(c.id);
        if (k > 1) {
          getAttrs(c.id, typeOf.get(c.id)).slice(0, k - 1).forEach(([key, v], j) => {
            labelG.append('text').attr('x', sgn * colX).attr('y', c.y + lh * (j + 1.5)).attr('dy', '0.34em')
              .attr('text-anchor', anchor).attr('font-size', font * 0.92).attr('fill', '#444')
              .text(clip(`${key}: ${v}`));
          });
        }
      });
      if (hidden) {
        labelG.append('text').attr('x', sgn * colX).attr('y', yMax - lh / 2).attr('dy', '0.34em')
          .attr('text-anchor', anchor).attr('font-size', font * 0.92).attr('font-style', 'italic').attr('fill', '#777')
          .text(`+${hidden} more`);
      }
    });
  }

  function renderInfo() {
    info.textContent = '';
    if (!lay || !lay.big || !cur) return;
    info.style.fontSize = CHORD_BIG.font + 'px';
    const h = document.createElement('div');
    h.style.fontWeight = 'bold';
    h.textContent = `${cur} (${typeOf.get(cur)}) — ${(incident.get(cur) || []).length} links`;
    info.appendChild(h);
    getAttrs(cur, typeOf.get(cur)).forEach(([k, v]) => {
      const r = document.createElement('div');
      r.textContent = `${k}: ${v}`;
      info.appendChild(r);
    });
  }

  function highlight(id) {
    cur = id && leafById.has(id) ? id : null;
    hlG.selectAll('*').remove();
    if (!cur) {
      related = new Set();
      baseG.attr('opacity', 1);
    } else {
      related = new Set([cur, ...neighborsOf(cur)]);
      baseG.attr('opacity', 0.15);
      hlG.selectAll('path').data((incident.get(cur) || []).map((i) => E[i])).join('path')
        .attr('d', (e) => e.d)
        .attr('stroke', (e) => linkColor[typeOf.get(e.a === cur ? e.b : e.a)])
        .attr('stroke-opacity', 0.9).style('vector-effect', 'non-scaling-stroke');
    }
    renderLinks();
    renderNodes();
    renderLabels();
    renderInfo();
  }

  function applyLayout() {
    const big = chordExpanded;
    let W, H, labelCol, topReserve, legendFont, bottomReserve;
    if (big) {
      legendFont = CHORD_BIG.legendFont;
      W = window.innerWidth * CHORD_BIG.widthVw / 100;
      H = window.innerHeight;
      labelCol = Math.max(110, CHORD_BIG.labelColFrac * W);
      topReserve = CHORD_BIG.topReserve;
      bottomReserve = 4;
      Object.assign(box.style, { left: '0px', top: '0px', width: CHORD_BIG.widthVw + 'vw', height: '100vh' });
    } else {
      legendFont = CHORD_MINI.legendFont;
      W = CHORD_MINI.width;
      H = CHORD_MINI.size;
      labelCol = CHORD_MINI.labelCol;
      topReserve = 4;
      bottomReserve = Math.ceil(types.length * legendFont * 1.25) + 4;
      Object.assign(box.style, {
        left: CHORD_MINI.left + 'px', top: CHORD_MINI.top + 'px', width: CHORD_MINI.width + 'px', height: CHORD_MINI.size + 'px'
      });
    }
    // s — сколько пикселей экрана в одной внутренней единице
    const D = Math.max(40, Math.min(W - 2 * labelCol, H - 2 * topReserve));
    const s = D / (2 * (RING_OUT + 2));
    lay = { big, s, W, H, labelCol, yMin: -H / 2 + (big ? topReserve : 4), yMax: H / 2 - bottomReserve };
    svg.attr('width', W).attr('height', H).attr('viewBox', `${-W / (2 * s)} ${-H / (2 * s)} ${W / s} ${H / s}`);

    // Легенда — сразу под кругом, кнопка раскрытия — у правого верхнего края круга
    legend.style.fontSize = legendFont + 'px';

    if (big) {
      legend.style.fontSize = legendFont + 5 + 'px';

      Object.assign(legend.style, {
        flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center',
        alignItems: 'center', gap: '0 14px',
        left: '0px', bottom: 'auto', width: W + 'px',
        top: Math.round(H / 2 + D / 2 + 50) + 'px',
      });
    }

    btn.style.right = 'auto';
    btn.style.left = Math.round(Math.min(W - 24, W / 2 + D / 2 + 25)) + 'px';
    btn.style.top = big ? Math.max(2, Math.round(H / 2 - D / 2 - 22)) + 'px' : Math.max(2, Math.round(H / 2 - D / 2 + 100)) + 'px';
    btn.textContent = big ? '⤬' : '⤢';
    btn.title = big ? 'Collapse' : 'Expand to the left half of the screen';
    // Раскрытая диаграмма закрывает левую половину — сдвигаем основную диаграмму вправо
    if (shiftTarget) shiftTarget.style.marginLeft = big && visible ? CHORD_BIG.widthVw + 'vw' : '';
    renderLinks();
    renderNodes();
    renderLabels();
    renderInfo();
  }

  window.__chordResize = () => { if (chordExpanded) applyLayout(); };
  window.addEventListener('resize', window.__chordResize);

  applyLayout();
  highlight(null);

  return {
    highlight,
    setVisible(v) {
      visible = v;
      box.style.display = v ? null : 'none';
      if (shiftTarget) shiftTarget.style.marginLeft = chordExpanded && visible ? CHORD_BIG.widthVw + 'vw' : '';
    }
  };
}

export default function SankeyFun (
  { links, svgRef, vertices, eventlog, objectData },
  {
    nodes,
    // an iterable of link objects (typically [{source, target}, …]
    format = ",", // a function or format specifier for values in titles
    align = "justify", // convenience shorthand for nodeAlign
    nodeId = (d) => d.id, // given d in nodes, returns a unique identifier (string)
    nodeIndex = (d) => d.index,
    nodeGroup, // given d in nodes, returns an (ordinal) value for color
    nodeGroups, // an array of ordinal values representing the node groups
    nodeLabel, // given d in (computed) nodes, text to label the associated rect
    nodeTitle = (d) => `${d.id}\n`, // given d in (computed) nodes, hover text
    nodeAlign = align, // Sankey node alignment strategy: left, right, justify, center
    nodeWidth = 100, // width of node rects
    nodePadding = 0, //18, // vertical separation between adjacent nodes
    nodeLabelPadding = 6, // horizontal separation between node and label
    nodeStroke = "currentColor", // stroke around node rects
    nodeStrokeWidth = 5, // width of stroke around node rects, in pixels
    nodeStrokeOpacity, // opacity of stroke around node rects
    nodeStrokeLinejoin, // line join for stroke around node rects
    linkSource = ({ source }) => source, // given d in links, returns a node identifier string
    linkTarget = ({ target }) => target, // given d in links, returns a node identifier string
    linkValue = ({ value }) => value, // given d in links, returns the quantitative value
    linkValueLabel = ({ valueLabel }) => valueLabel, // given d in links, returns the quantitative value
    linkCycles = ({ cycle_1 }) => cycle_1,
    linkItems = ({ items }) => items,
    linkCost = ({ cost }) => cost,
    linkNum = ({ itemsNum }) => itemsNum,
    linkPath = d3Sankey.sankeyLinkHorizontal(), // given d in (computed) links, returns the SVG path
    linkTitle = (d) => `${d.source.id} → ${d.target.id}\n${format(d.value)}`, // given d in (computed) links
    linkColor = "source-target", // source, target, source-target, or static color
    linkStrokeOpacity = 1, // link stroke opacity
    linkMixBlendMode = "multiply", // link blending mode
    colors =  [d3.color("grey").copy({opacity: 0.6})],//d3.schemeTableau10, // array of colors
    width = 640, // outer width, in pixels
    height = 400, // outer height, in pixels
    marginTop = 90, // top margin, in pixels (место под фильтры событий)
    marginRight = 30,//parseNodes.filter(el => el.includes('col ')).length > 5 ? -1000 : 1, // right margin, in pixels
    marginBottom = 5, // bottom margin, in pixels
    marginLeft = 100 // left margin, in pixels
  } = {}
) {
  var parseNodes = [];
  if (!isEmpty(vertices)) {
    var columns = vertices.resultData.data.map(function(item){return item;});
    localStorage.setItem('nodesNumber'+vertices.name, columns[0].length);

    for (let i = 0; i < Object.keys(columns[0]).length; i++) {
      parseNodes.push('col ' + columns[0][i]);
      
      for (let j = 1; j < Object.keys(columns).length; j++) {
        parseNodes.push(`col${i+1} ` + columns[j][i]);
          parseNodes.push(`1.` + columns[0][i] + ` ` + columns[j][i]); // парсить source и target и добавлять 1. и 2.
          parseNodes.push(`2.` + columns[0][i] + ` ` + columns[j][i]);
          parseNodes.push(`3.` + columns[0][i] + ` ` + columns[j][i]);
          parseNodes.push(columns[0][i] + ` ` + columns[j][i]);
      }
    }
  }
  
  // Convert nodeAlign from a name to a function (since d3-sankey is not part of core d3).
  if (typeof nodeAlign !== "function")
    nodeAlign =
      {
        left: d3Sankey.sankeyLeft,
        right: d3Sankey.sankeyRight,
        center: d3Sankey.sankeyCenter,
      }[nodeAlign] ?? d3Sankey.sankeyJustify;

  // Compute values.
  const LI = [...Array(links.length).keys()];
  const LS = d3.map(links, linkSource).map(intern);
  const LT = d3.map(links, linkTarget).map(intern);
  const LV = d3.map(links, linkValue);
  const LVL = d3.map(links, linkValueLabel);
  const LC = d3.map(links, linkCycles);
  const LIt = d3.map(links, linkItems);
  const LCost = d3.map(links, linkCost);

  if (nodes === undefined) {
    nodes = []
    var addedNodes = [];
    var cycles = {};
    var items = [];
    var sum = {};
    var itemsNum = {};

    links.forEach(function (d) {
      if (typeof d.source !== 'undefined' && typeof d.target !== 'undefined') {
        addedNodes.push(d.source);
        addedNodes.push(d.target);
        if (typeof d.cost !== 'undefined') {
          sum[d.source] = d.cost.toFixed(2)
        }

        if (typeof d.itemsNum !== 'undefined') {
          itemsNum[d.source] = d.itemsNum
        }

        if (d.cycle_1 !== 0 && typeof d.cycle_1 !== 'undefined') {
          if (!cycles[d.source]) {
            cycles[d.source] = d.cycle_1;
            items[d.source] = d.items;
          }
        }
      }
    });

    if (isEmpty(vertices)) {
      parseNodes = addedNodes;
    }

    var parseNodes2 = parseNodes.filter(item => addedNodes.includes(item));
      
    var i = 0;
    parseNodes2.forEach(function (d) {
      nodes.push({ "id": d, "index": i});
      i += 1;
    });
        
    //nodes = Array.from(d3.union(LS, LT), (id, index) => ({ id, index }));
  }

  const N = d3.map(nodes, nodeId).map(intern);
  const I = d3.map(nodes, nodeIndex).map(intern);
  const G = nodeGroup == null ? null : d3.map(nodes, nodeGroup).map(intern);

  // Replace the input nodes and links with mutable objects for the simulation.
  nodes = d3.map(nodes, (_, i) => ({ id: N[i], index: I[i] }));
  //nodes = nodes.filter(item => !(item.id.includes('null')));

  links = d3.map(links, (_, i) => ({
    index: LI[i],
    source: LS[i],
    target: LT[i],
    value: LV[i],
    valueLabel: LVL[i],
    cycle_1: LC[i],
    items: LIt[i]
  }));

  const svg = d3.select(svgRef.current);

  svg.selectAll("*").remove();

  svg
  .attr("width", width)
  .attr("height", height)
  .style("white-space", "nowrap");

  const greyColor = d3.color("grey").copy({opacity: 0.4});
  const greyCycleColor = d3.rgb(128, 128, 128).copy({opacity: 0.8});
  const greenColor = d3.color("green").copy({opacity: 0.8});
  const blueColor = d3.color("steelblue").copy({opacity: 1});
  const whiteColor = d3.color("white").copy({opacity: 0.8});
  const yellowColor = d3.rgb(255, 215, 0).copy({opacity: 0.8});
  const yellowCycleColor = d3.rgb(204, 102, 0).copy({opacity: 0.8});
  const redColor = d3.rgb(255, 153, 204).copy({opacity: 1});
  const redCycleColor = d3.rgb(217, 28, 97).copy({opacity: 0.8});
  const lightYellowColor = d3.rgb(255, 215, 0).copy({opacity: 0.3});
  const lightRedColor = d3.rgb(255,204,229).copy({opacity: 1}); //d3.rgb(255, 99, 71).copy({opacity: 0.4});
  const lightGreyColor = d3.color("grey").copy({opacity: 0.1});
  const cycleColor = d3.rgb(255, 0, 0).copy({opacity: 1});

  var nodeColors = {
  }

  var flowColors = {
  }

  var linkLabels = []

  links.forEach((element) => {
    if (typeof element.source !== 'undefined' && typeof element.target !== 'undefined') {
      linkLabels.push(element.value)
      if (element.source.includes('1.') && element.target.includes('1.') && !element.source.includes('pass_')) {
        flowColors[element.index] = blueColor;
      } else if (element.source.includes('2.') && element.target.includes('2.')) {
        flowColors[element.index] = greenColor;
      } else if (element.source.includes('3.') && element.target.includes('3.')) {
        getGradient(element.source.x0, element.source.x1, element.source.y0, element.source.y1);
        flowColors[element.index] = "url(#svgGradient)";
      } else if ((element.source.includes('🔁') || element.target.includes('🔁')) && !element.source.includes('pass') && !element.target.includes('pass')) {
        if (element.source.includes(' order') && element.target.includes(' order')) {
          flowColors[element.index] = yellowCycleColor.copy({opacity: 0.8});
        } else if (element.source.includes(' item') && element.target.includes(' item')) {
          flowColors[element.index] = redCycleColor.copy({opacity: 0.8});
        } else if (element.source.includes(' package') && element.target.includes(' package')) {
          flowColors[element.index] = greyCycleColor.copy({opacity: 0.8});
        } else {
          return cycleColor;
        }
      } else if (element.source.includes(' order') && element.target.includes(' order')) {
        flowColors[element.index] = lightYellowColor;
      } else if (element.source.includes(' item') && element.target.includes(' item')) {
        flowColors[element.index] = lightRedColor;
      } else if (element.source.includes('pass_') || element.target.includes('pass_')) {
        flowColors[element.index] = whiteColor;
      } else {
        flowColors[element.index] = lightGreyColor;
      }
    }
  });

  // Ignore a group-based linkColor option if no groups are specified.
  if (!G && ["source", "target", "source-target"].includes(linkColor))
    linkColor = "currentColor";

  // Compute default domains.
  if (G && nodeGroups === undefined) nodeGroups = G;
  // Construct the scales.
  const color = nodeGroup == null ? "null" : d3.scaleOrdinal(nodeGroups, colors);

  // Compute the Sankey layout.
  d3Sankey
    .sankey()
    .nodeId(({ index: i }) => N[i])
    .nodeAlign(customAlign)
    .nodeWidth(nodeWidth)
    .nodePadding(nodePadding)
    .nodeSort(null)
    .extent([
      [marginLeft, marginTop],
      [width - marginRight, height - marginBottom]
    ])({ nodes, links });

    // ===== Длительности: раскладка вершин по оси времени =====
    const timeInfo = applyTimeLayout(nodes, links, { nodeWidth, marginLeft, marginRight });
    const midX = timeInfo.totalWidth / 2; // замена width / 2 для выравнивания подписей
    svg.attr("width", Math.max(width, timeInfo.totalWidth));

    // Сортируем узлы по `depth`, чтобы идти сверху вниз
    nodes.sort((a, b) => a.depth - b.depth || a.y0 - b.y0);

    let lastY = marginTop; // Начальная координата Y
    let lastDepth = 0

    nodes.forEach((node, i) => {
        if (node.depth !== lastDepth) {
          lastY = marginTop;
          lastDepth = node.depth;
        }
        var y = node.y1 - node.y0;
        if (node.id.includes('cycle')) {
          node.y0 = lastY; // Верхняя граница узла
          node.y1 = node.y0 + y; // Оставляем исходную высоту
        }
        lastY = lastY + y + nodePadding; // Сдвигаем следующий узел вниз
    });

    links.forEach(link => {
      if (link.source.id.includes('cycle') && link.y0 > link.source.y1 && link.value === link.source.value) {
        link.y0 = (link.source.y0 + link.source.y1) / 2;
        link.y1 = (link.target.y0 + link.target.y1) / 2;
      }
    })

  // Compute titles and labels using layout nodes, so as to access aggregate values.
  if (typeof format !== "function") format = d3.format(format);
  const Tl =
    nodeLabel === undefined
      ? N
      : nodeLabel == null
      ? null
      : d3.map(nodes, nodeLabel);
  const Tt = nodeTitle == null ? null : d3.map(nodes, nodeTitle);
  const Lt = linkTitle == null ? null : d3.map(links, linkTitle);

  var nodeLabels = []

  nodes.forEach(element => {
    var val = 0;

    element.sourceLinks.forEach(element2 => {
      val += element2.valueLabel == null ? element2.value : element2.valueLabel
    });
    if (element.sourceLinks && element.sourceLinks.length === 0) {
      element.targetLinks.forEach(element2 => {
        val += element2.valueLabel == null ? element2.value : element2.valueLabel
      });
    }
    nodeLabels[element.id] = val
  });

  // A unique identifier for clip paths (to avoid conflicts).
  const uid = `O-${Math.random().toString(16).slice(2)}`;

  const link = svg
    .append("g")
    .attr("fill", "none")
    .attr("stroke-opacity", linkStrokeOpacity)
    .selectAll("g")
    .data(links)
    .join("g")
    .append("path")
    .attr("d", linkPath)
    .attr(
      "stroke", d => d.source.id.includes("col") ? "#00000000" : flowColors[d.index]
    )
    .style("stroke-width", ({ width }) => Math.max(3, width - 2)) // inner paddind node and link
    .attr("stroke-linecap", "butt")
    .style("z-index", 1)
    .call(
      Lt
        ? (path) => path.append("title").text(({ index: i }) => {
          return !Lt[i].includes("col") && !Lt[i].includes("pass") ? Lt[i] : ""; //+ "\ninfo" : "";
        })
        : () => {}
    )

  link.select("title").text(function (d) {
    const t = d3.select(this).text();
    if (!t || !d.duration) return t;
    return t + `\navg duration: ${fmtDur(d.duration.avg)} (min ${fmtDur(d.duration.min)}, max ${fmtDur(d.duration.max)})`;
  });

  const node = svg
    .append("g")
    .selectAll("rect")
    .data(nodes)
    .join("rect")
    .attr("data-id", d => d.id)
    .attr("rx",(d) => d.id.includes("col") ? 5 : 0)
    .attr("x", (d) => d.x0)
    .attr("y", (d) => d.id.includes('pas') ? d.y0 + 1 : d.y0)
    .attr("height", (d) => d.id.includes('pas') ? Math.max(4, d.y1 - d.y0 - 2) : Math.max(4, d.y1 - d.y0))
    .attr("width", (d) => d.x1 - d.x0)
    .style("z-index", 2)
    .call(
      Tt
        ? (path) => path.append("title").text(({ index: i }) => {
          if (Tt[i].split(' ')[1] === 'order' + `\n`) {
            const resultText = (() => {
              try {
                const distribution = itemsNum[Tt[i]?.split('\n')[0]]?.lengthDistribution ?? {};
                
                return Object.entries(distribution)
                  .filter(([items]) => items !== '0')
                  .map(([items, count]) => `${count} orders contain ${items} item${items !== '1' ? 's' : ''} each`)
                  .join('\n');
              } catch (error) {
                console.error("Error processing order data:", error);
                return "Could not process order distribution";
              }
            })();

            return !Tt[i].includes("col") && !Tt[i].includes("pass") ? 'event: ' + Tt[i].split(' ')[0] + `\n` +
              'obj. type: ' + Tt[i].split(' ')[1] + 'avr. cost: ' + sum[Tt[i].split('\n')[0]] + `\n` +
              'avr. items count: ' + itemsNum[Tt[i].split('\n')[0]]?.average : ""; //+ `\n` + resultText: "";
          } else {
            return !Tt[i].includes("col") && !Tt[i].includes("pass") ? 'event: ' + Tt[i].split(' ')[0] + `\n` +
              'obj. type: ' + Tt[i].split(' ')[1] + 'avr. cost: ' + sum[Tt[i].split('\n')[0]] : "";
          }
        })
        : () => {}
    );

  node.select("title").text(function (d) {
    const t = d3.select(this).text();
    if (!t || !d.duration) return t;
    return t + `\navg duration: ${fmtDur(d.duration.avg)} (min ${fmtDur(d.duration.min)}, max ${fmtDur(d.duration.max)})`;
  });

  node.filter(item => !item.id.includes('pas'))
  .on('mouseenter', function(event, d) {
    const miniNode = document.querySelector(`.mini-map-with-links rect[data-id="${d.id}"]`);
    if (miniNode) {
      miniNode.classList.add('highlighted-white');
    }

    // Подсветка в DFG-графе
    const dfgNode = document.querySelector(`.dfg-container g[data-id*="${d.id}"]`);
    if (dfgNode) {
      dfgNode.classList.add('highlighted-dfg');
    }
  })
  .on('mouseleave', function(event, d) {
    const miniNode = document.querySelector(`.mini-map-with-links rect[data-id="${d.id}"]`);
    if (miniNode) {
      miniNode.classList.remove('highlighted-white');
    }

    // Убрать подсветку в DFG-графе
    const dfgNode = document.querySelector(`.dfg-container g[data-id*="${d.id}"]`);
    if (dfgNode) {
      dfgNode.classList.remove('highlighted-dfg');
    }
  });

//Добавление бар-чартов
  nodeGroup = svg
    .append("g")
    .selectAll("g")
    .data(nodes)
    .join("g")
    .attr("transform", (d) => `translate(${d.x0},${d.y0})`);
  
    nodeGroup.each(function(d) {
      if (cycles[d.id] && d.y1 - d.y0 > 40) {
        // Определяем максимальный ключ, чтобы узнать размер массива
        const maxKey = Math.max(...Object.keys(cycles[d.id]).map(Number));
        // Создаем массив длиной `maxKey` и заполняем его нулями
        var result = Array(maxKey).fill(0);

        // Заполняем массив значениями из словаря
        Object.entries(cycles[d.id]).forEach(([key, value]) => {
          result[Number(key) - 1] = value; // -1, так как массив начинается с 0
        });

        // Разбиваем массив на две части
        const firstPart = result.slice(0, 4); // Берем первые 4 элемента
        const sum = result.slice(4).reduce((acc, curr) => acc + curr, 0); // Суммируем все элементы начиная с 5

        // Объединяем первую часть и сумму
        result = [...firstPart, sum];
      
      const barChartData = result; // Используем данные из массива cycles
      const nodeWidth = d.x1 - d.x0; // Ширина узла
      const nodeHeight = d.y1 - d.y0; // Высота узла
  
      const barChartWidth = nodeWidth * 0.9; // Ширина бар-чарта (90% ширины узла)
      const barChartHeight = nodeHeight * 0.3; // Высота бар-чарта (30% высоты узла)
  
      const barScale = d3.scaleLinear()
          .domain([0, d3.max(barChartData)])
          .range([0, barChartHeight]);
  
      // Добавляем бар-чарт в правый нижний угол
      const bars = d3.select(this)
          .append("g")
          .attr("class", "bar-chart")
          .attr(
              "transform",
              `translate(${nodeWidth - barChartWidth - 3}, ${nodeHeight - barChartHeight - 2})`
          ); // Смещаем в правый нижний угол узла с отступом 3px
  
      bars.selectAll("rect")
          .data(barChartData)
          .join("rect")
          .attr("x", (d, i) => (i * (barChartWidth / barChartData.length))) // Распределение по ширине
          .attr("y", d => barChartHeight - barScale(d)) // Верхняя точка
          .attr("width", barChartWidth / barChartData.length - 2) // Ширина с отступом
          .attr("height", d => barScale(d)) // Высота столбца
          .style("fill", "steelblue");

        const barWidth = barChartWidth / barChartData.length - 3;
        
        bars.selectAll("text")
          .data(barChartData)
          .join("text")
          .attr("x", (d, i) => i * (barWidth + 4) + barWidth / 2) // Центр столбца
          .attr("y", d => barChartHeight - barScale(d) / 2)
          .text(d => d) // Отображаем значение
          .attr("text-anchor", "middle") // Центрируем текст
          .attr("fill", "white") // Цвет текста
          .style("font-size", "8px");
        }
  });

  nodes.forEach((element) => {
    if (element.id.includes('pass_')) {
      nodeColors[element.index] = whiteColor;
    }
    else if (element.id.includes('pass') && !element.id.includes('1.')) {
      // if (element.sourceLinks.length === 0 || element.targetLinks.length === 0) {
      //   nodeColors[element.index] = whiteColor;
      // } else {
      //   nodeColors[element.index] = d3.color("grey").copy({opacity: 0.2});
      // }
      if (element.id.includes(' order')) {
        nodeColors[element.index] = lightYellowColor;
      } else if (element.id.includes(' item')) {
        nodeColors[element.index] = lightRedColor;
      } else {
        nodeColors[element.index] = lightGreyColor;
      }
    } else if (element.id.includes('pas') && element.id.includes(' item') && !element.id.includes('1.')) {
      nodeColors[element.index] = redCycleColor.copy({opacity: 0.4});
    } else if (element.id.includes('🔁') && !element.id.includes('col') && !element.id.includes('1.')) {
      if (element.id.includes(' order')) {
        nodeColors[element.index] = yellowCycleColor.copy({opacity: 0.6});
      } else if (element.id.includes(' item')) {
        nodeColors[element.index] = redCycleColor.copy({opacity: 0.6});
      } else {
        nodeColors[element.index] = greyCycleColor;
      }
      //nodeColors[element.index] = cycleColor.copy({opacity: 0.5});
    } else if (element.id.includes('1.')) {
      if (element.id.includes('pas')) {
        nodeColors[element.index] = blueColor.copy({opacity: 0.4});
      } else {
        nodeColors[element.index] = blueColor;
      }
    } else if (element.id.includes('2.')) {
      nodeColors[element.index] = greenColor;
    } else if (element.id.includes('3.')) {
      getGradient(element.x0, element.x1, element.y0, element.y1);
      nodeColors[element.index] = "url(#svgGradient)";
    } else if (element.id.includes('col')) { //|| element.id.includes('-')) {
      nodeColors[element.index] = whiteColor;
    } else if (element.id.includes(' order')) {
      nodeColors[element.index] = yellowColor;
    } else if (element.id.includes(' item')) {
      nodeColors[element.index] = redColor;
    } 
    else {
      nodeColors[element.index] = greyColor;
    }
  });

  links.forEach((element) => {
    if (typeof element.source !== 'undefined' && typeof element.target !== 'undefined') {
      if (element.source.id.includes('pass') && (element.source.sourceLinks.length === 0 || element.source.targetLinks.length === 0)) {
        flowColors[element.index] = whiteColor;
      } 
      if (element.target.id.includes('pass') && (element.target.sourceLinks.length === 0 || element.target.targetLinks.length === 0)) {
        flowColors[element.index] = whiteColor;
      } 
      if (element.target.id.includes('pass_') || element.source.id.includes('pass_')) {
        flowColors[element.index] = whiteColor;
      }
    }
  });

  if (G) node.attr("fill", ({ index: i }) => nodeColors[i]);
  if (Tt) node.append("title").text(({ index: i }) => {
    return !Tt[i].includes("col") ? Tt[i] : ""; //+ "\ninfo" : "";
  })

  // Add the link text
  svg.append("g").selectAll(".link")
    .data(links)
    .enter()
    .append("text")
    .attr('class', 'linkText')
    .attr("font-size", 14)
    .attr("x", function(d) { return d.source.id.includes('cycle') ? d.source.x1 + 30 : d.target.x0 - 20; })
    .attr("y", function(d) { return (d.y1); })
    .attr("dy", "0.35em")
    .attr("text-anchor", "end")
    .attr("transform", null)
    .text(function(d) { return !d.source.id.includes("col") & d.value !== 0 & !d.target.id.includes("pas") & !d.source.id.includes("pass_") & !d.source.id.includes("cycle_pas") ? d.valueLabel : ""; })
    .attr("text-anchor", "end")
    //.attr("text-anchor", function(d) { return d.source.id.includes('cycle') ?  "start" : "end" })

    // Add the link text
  svg.append("g").selectAll(".link")
  .data(links)
  .enter()
  .append("text")
  .attr('class', 'linkText')
  .attr("font-size", 13)
  .attr("x", function(d) { return d.source.id.includes('cycle') ? d.source.x1 + 30 : d.target.x0 - 20; })
  .attr("y", function(d) { return (d.y1 + 15); })
  .attr("dy", "0.35em")
  .attr("text-anchor", "end")
  .attr("transform", null)
  .text(function(d) { 
    var cycl = 0;
    links.forEach((link) => {
      if (link.target.id === d.target.id + '_cycle' || link.target.id === d.target.id + '_cycle_pas') {
        cycl += link.value;
      }
    })
    return cycl !== 0 &!d.source.id.includes("col") & d.value !== 0 & !d.target.id.includes("pass") & !d.source.id.includes("pass_") & !d.source.id.includes("cycle_pas") ? '+ ' + cycl : ""; })
  .attr("text-anchor", "end")

  if (Tl) {
    svg
      .append("g")
      .attr("font-family", "sans-serif")
      .attr("font-weight", "bold")
      .selectAll("text")
      .data(nodes)
      .join("text")
      .attr("font-size", (d) =>  (
        d.id.includes("col ") ? 17 : 15
      ))
      .attr("x", (d) => {
        if (d.id.includes("col ")) {
          return d.x0 < midX ? d.x0 + 1 : d.x0 - 6;
        } else {
          return d.x0 < midX ? d.x0 + 1 : d.x0 - 1;
        }
      }
        // d.x0 < midX ? d.x0 + 1 : d.x0 - 1
      )
      .attr("y", (d) => (d.y1 + d.y0) / 2)
      .attr("dy", "0.35em")
      .attr("text-anchor", "start")
      .text(({ index: i }) =>  {
        const tail = ([x,...xs]) => String(xs.join(" "));
        if (String(Tl[i]).includes("col") && !String(Tl[i]).includes("pas") && nodes[i].value > 0 && String(Tl[i]).includes("col ")) {
          if (String(Tl[i]).includes("🔁")) {
            return tail((String(Tl[i].replaceAll('_', ' ')).split(' '))).split("🔁")[0] + " 🔁";
          } else {
            return tail((String(Tl[i].replaceAll('_', ' ')).split(' ')));
          }
        } else {
          return "";
        }
        return String(Tl[i]).includes("col") ?  tail((String(Tl[i].replaceAll('_', ' ')).split(' '))): ""; // String(Tl[i]).replace("col", '') : tail((String(Tl[i]).split(' ')));
      });

      svg
      .append("g")
      .attr("font-family", "sans-serif")
      .attr("font-weight", "bold")
      .selectAll("text")
      .data(nodes)
      .join("text")
      .attr("font-size", (d) => {
        var k = 0;
        d.sourceLinks.forEach(link => {
          if (typeof cycles[link.source.id] !== 'undefined') {
            k = 1;
          }
        });
        return k === 0 ? 16 : 10;
      })
      .attr("x", (d) => d.x0 < midX ? d.x0 + 10 : d.x0 + 10)
      .attr("y", (d) => (d.y1 + d.y0) / 2) //(d) => (d.y1 + d.y0) / 2 + 20)
      .attr("dy", "0.35em")
      .attr("text-anchor", "start")
      .text(({ index: i }) => {
        var flag = false

            nodes.forEach((node) => {
              if (node.id === Tt[i].split(' ')[0] + ' ' + Tt[i].split(' ')[1].split('_')[0]) {
                flag = true
              }
            })

        if (!Tt[i].includes("col") & !Tt[i].includes("pass") & !flag & !Tt[i].includes("cycle_pas") & Tt[i].split('\n')[1] !== "0" && nodes[i].y1 - nodes[i].y0 >= 40) {
          if (typeof cycles[Tt[i].split('\n')[0]] !== 'undefined') {
            return 'unique ' + nodeLabels[Tt[i].split('\n')[0]]
          } else {
            var val = 0
            links.forEach((link) => {
              if (Tl[i] + '_cycle' === link.target.id || Tl[i] + '_cycle_pas' === link.target.id || Tl[i] + '_cycle' === link.source.id || Tl[i] === link.target.id) {
                val += link.value
              }
            })
            if (val === nodeLabels[Tt[i].split('\n')[0]] || val === 0) {
              return nodeLabels[Tt[i].split('\n')[0]];
            } else {
              return val + ' (unique ' + nodeLabels[Tt[i].split('\n')[0]] + ' )'
            }
          }
        } else {
          return ""
        }
      });

      svg
      .append("g")
      .attr("font-family", "sans-serif")
      .attr("font-weight", "bold")
      .selectAll("text")
      .data(nodes)
      .join("text")
      .attr("font-size", 18)
      .attr("x", (d) => d.x0 < midX ? d.x0 - 10 : d.x0 - 10)
      .attr("y", (d) => (d.y1 + d.y0) / 2) //(d) => (d.y1 + d.y0) / 2 + 20)
      .attr("dy", "0.35em")
      .attr("text-anchor", "end")
      .text(({ index: i }) => {
        if (Tt[i].includes("place")) {
          if (Tt[i].includes(" item")) {
            if (Tt[i].includes("1.")) {
              return 'selected i.';
            } else {
              return 'items';
            }
          } else if (Tt[i].includes(" order")) {
            if (Tt[i].includes("1.")) {
              return 'selected o.';
            } else {
              return 'orders';
            }
          } else if (Tt[i].includes(" package")) {
            if (Tt[i].includes("1.")) {
              return 'selected p.';
            } else {
              return 'packages';
            }
          }
        }

        if (Tt[i].includes("create") && !Tt[i].includes("🔁")) {
          if (Tt[i].includes(" package")) {
            return 'packages';
          }
        }
      });

      svg
        .append("g")
        .attr("font-family", "sans-serif")
        .attr("font-weight", "bold")
        .selectAll("g")
        .data(nodes)
        .join("g")
        .each(function (d, i) {
      const group = d3.select(this);

      if (!Tt[i].includes("col") && !Tt[i].includes("pass") && Tt[i].split("\n")[1] !== "0") {
        if (typeof cycles[Tt[i].split("\n")[0]] !== "undefined") {
        // Добавляем текст
        group
          .append("text")
          .attr("font-size", nodes[i].y1 - nodes[i].y0 >= 40 ? 14 : 11)
          .attr("x", d.x0 < midX ? d.x0 + 10 : d.x0 + 10) // Позиция текста по X
          .attr("y", d.y1 - d.y0 >= 40 ? (d.y1 + d.y0) / 2 - 15 : (d.y1 + d.y0) / 2) // Позиция текста по Y
          .attr("dy", "0.35em")
          .attr("text-anchor", "start")
          .text(() => {
            // var flag = false

            // nodes.forEach((node) => {
            //   if (node.id === Tt[i].split(' ')[0] + ' ' + Tt[i].split(' ')[1].split('_')[0]) {
            //     flag = true
            //   }
            // })

            if (!Tt[i].includes("col") && !Tt[i].includes("pass") &&
            Tt[i].split("\n")[1] !== "0") {
              if (typeof cycles[Tt[i].split("\n")[0]] !== "undefined") {
                if (nodes[i].y1 - nodes[i].y0 >= 40) {
                  return Object.entries(cycles[Tt[i].split('\n')[0]]).reduce((acc, [key, value]) => acc + key * value, 0);
                } else {
                  return Object.entries(cycles[Tt[i].split('\n')[0]]).reduce((acc, [key, value]) => acc + key * value, 0) + '  (uni. ' + nodeLabels[Tt[i].split('\n')[0]] + ')';
                }
              } else {
                return "";
              }
            }
          });
        
    
    // Добавляем "кнопку" рядом с текстом
    group
      .append("rect")
      .attr("x", d.x0 < midX ? d.x0 + 77 : d.x0 + 77) // Позиция кнопки рядом с текстом
      .attr("y", (d.y1 + d.y0) / 2 - 8) // Позиция кнопки по Y
      .attr("width", 18) // Ширина кнопки
      .attr("height", 16) // Высота кнопки
      .attr("fill", "white") // Цвет кнопки
      .attr("rx", 4) // Скругленные углы
      .style("cursor", "pointer") // Указатель "рука" при наведении
      .on("click", () => {
        window.openModal(`Detailed information about cycle: \n\n${d.id}`, Object.values(d.sourceLinks[0].cycle_1), items[d.id], eventlog);
      });

    // Добавляем иконку внутри кнопки (например, "+" или "↻")
    group
      .append("text")
      .attr("x", d.x0 < midX ? d.x0 + 87 : d.x0 + 87) // Позиция текста в кнопке
      .attr("y", (d.y1 + d.y0) / 2 + 6) // Центрируем текст в кнопке
      .attr("text-anchor", "middle")
      .attr("font-size", 22)
      .attr("fill", "black")
      .text("⟳")
      .style("pointer-events", "none"); // Чтобы текст не перекрывал событие клика на кнопку
      }
      }
    });
  }

    // ===== Временная шкала под диаграммой =====
  // Графики распределения — ПОД осью, одинакового размера, выровнены по синим отрезкам.
  function drawTimeline() {
    d3.selectAll('.sankey-time-tooltip').remove();

    const { pxPerMin, layerX, layerW, gapPx, gapMin, layerCount, totalMin, totalWidth } = timeInfo;
    const mainNodes = nodes.filter((n) => n.base && n.base.isMain && n.duration);
    const events = Array.from(d3.group(mainNodes, (n) => n.base.event), ([event, group]) => ({
      event,
      nodes: group,
      duration: group[0].duration,
      x0: d3.min(group, (n) => n.x0),
      x1: d3.max(group, (n) => n.x1)
    }));

    // === Геометрия ===
    const chartH = 38;             // высота графика распределения
    const barH = 4;               // высота отрезка avg на оси
    const top = height - marginBottom + 35;        // верх блока «отрезки на оси»
    const axisY = top + barH + 4;                  // ось времени
    const tickY = axisY + 18;                      // подписи делений
    const chartTop = tickY + 40;                   // верх графиков (под осью)
    const chartBottom = chartTop + chartH;
    const labelBottomY = chartBottom + 13;         // подписи min/max под графиком

    // Одинаковый размер всех графиков.
    const availW = totalWidth - marginLeft - marginRight;
    const slotGap = 24;
    const chartW = Math.max(50, Math.min(160, availW / Math.max(1, events.length) - slotGap));

    // Увеличиваем SVG по высоте
    svg.attr("height", labelBottomY + 30);

    const tooltip = d3.select(document.body)
      .append('div')
      .attr('class', 'sankey-time-tooltip')
      .style('position', 'fixed')
      .style('display', 'none')
      .style('pointer-events', 'none')
      .style('z-index', 2000)
      .style('background', 'rgba(30,30,30,0.92)')
      .style('color', '#fff')
      .style('padding', '6px 10px')
      .style('border-radius', '4px')
      .style('font', '13px sans-serif')
      .style('line-height', '1.4');

    const tl = svg.append('g').attr('class', 'sankey-timeline').attr('font-family', 'sans-serif');

    // === Ось времени ===
    tl.append('line')
      .attr('x1', marginLeft).attr('x2', totalWidth - marginRight)
      .attr('y1', axisY).attr('y2', axisY)
      .attr('stroke', '#555').attr('stroke-width', 1.5);

    const stepCandidates = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080];
    const step = stepCandidates.find((s) => s * pxPerMin >= 80) || stepCandidates[stepCandidates.length - 1];
    for (let t = 0; t <= totalMin + 1e-6; t += step) {
      const x = marginLeft + t * pxPerMin;
      tl.append('line').attr('x1', x).attr('x2', x).attr('y1', axisY).attr('y2', axisY + 6).attr('stroke', '#555');
      tl.append('text').attr('x', x).attr('y', tickY).attr('text-anchor', 'middle')
        .attr('font-size', 12).attr('fill', '#333')
        .text(t === 0 ? '0' : fmtDur(t));
    }

    // Заголовок оси (слева)
    // tl.append('text')
    //   .attr('x', marginLeft - 10)
    //   .attr('y', axisY + 8)
    //   .attr('text-anchor', 'end')
    //   .attr('font-size', 12)
    //   .attr('font-weight', 'bold')
    //   .selectAll('tspan')
    //   .data(['Timeline'])
    //   .join('tspan')
    //     .attr('x', marginLeft - 10)
    //     .attr('dy', (d, i) => i === 0 ? 0 : 14)
    //     .text(d => d);

    tl.append('text')
      .attr('x', marginLeft - 10)
      .attr('y', axisY - 20)
      .attr('text-anchor', 'end')
      .attr('font-size', 12)
      .attr('font-weight', 'bold')
      .selectAll('tspan')
      .data(['Average duration', 'of events'])
      .join('tspan')
        .attr('x', marginLeft - 10)
        .attr('dy', (d, i) => i === 0 ? 0 : 14)
        .text(d => d);

    // Заголовок дорожки графиков (слева)
    tl.append('text')
      .attr('x', marginLeft - 10)
      .attr('y', chartTop + chartH / 2 - 6)
      .attr('text-anchor', 'end')
      .attr('font-size', 12)
      .attr('font-weight', 'bold')
      .selectAll('tspan')
      .data(['The distribution', 'of durations'])
      .join('tspan')
        .attr('x', marginLeft - 10)
        .attr('dy', (d, i) => i === 0 ? 0 : 14)
        .text(d => d);

    // Средние длительности потоков между колонками
    for (let k = 0; k < layerCount - 1; k++) {
      if (gapPx[k] < 55) continue;
      const cx = layerX[k] + layerW[k] + gapPx[k] / 2;
      tl.append('text').attr('x', cx).attr('y', axisY - 12)
        .attr('text-anchor', 'middle').attr('font-size', 11).attr('font-style', 'italic').attr('fill', '#666')
        .text('→ ' + fmtDur(gapMin[k]))
        .append('title').text('avg flow duration between events');
    }

    const setHighlight = (ev, on) => {
      ev.nodes.forEach((n) => {
        const r = svgRef.current.querySelector(`rect[data-id="${n.id}"]`);
        if (r) r.classList.toggle('highlighted', on);
      });
    };

    events.forEach((ev) => {
      const { min, avg, max } = ev.duration;
      const g = tl.append('g').attr('class', 'time-node');

      // Центр синего отрезка — центр графика
      const segCx = (ev.x0 + ev.x1) / 2;
      const gx0 = segCx - chartW / 2;
      const gx1 = segCx + chartW / 2;

      // ---- Синий отрезок на оси (привязан к реальным x0..x1 события) ----
      g.append('rect')
        .attr('x', ev.x0).attr('y', top).attr('width', Math.max(2, ev.x1 - ev.x0)).attr('height', barH)
        .attr('fill', '#9db7d5').attr('stroke', '#555').attr('stroke-width', 1)
        .style('cursor', 'pointer')
        .on('mouseenter', function () {
          setHighlight(ev, true);
          tooltip.style('display', 'block').html(
            `<b>${ev.event.replaceAll('_', ' ')}</b><br>` +
            `min: ${fmtDur(min)}<br>avg: ${fmtDur(avg)}<br>max: ${fmtDur(max)}`
          );
        })
        .on('mousemove', function (event) {
          tooltip.style('left', event.clientX + 12 + 'px').style('top', event.clientY + 12 + 'px');
        })
        .on('mouseleave', function () {
          setHighlight(ev, false);
          tooltip.style('display', 'none');
        });

      // Подпись avg над отрезком
      g.append('text')
        .attr('x', segCx).attr('y', top - 4)
        .attr('text-anchor', 'middle').attr('font-size', 11).attr('font-weight', 'bold')
        .text(fmtDur(avg));

      // Соединительная линия: центр отрезка → центр графика
      // g.append('line')
      //   .attr('x1', segCx).attr('x2', segCx)
      //   .attr('y1', axisY + 2)
      //   .attr('y2', chartTop)
      //   .attr('stroke', '#bbb')
      //   .attr('stroke-dasharray', '2,2')
      //   .attr('stroke-width', 0.8)
      //   .attr('opacity', 0.6);

      // ---- График распределения (выровнен по центру отрезка) ----
      const dist = getDistribution(ev.event, ev.duration);
      const xs = d3.scaleLinear().domain([min, max]).range([gx0, gx1]);
      const ys = d3.scaleLinear().domain([0, d3.max(dist, (d) => d.v) || 1]).range([chartTop + chartH, chartTop]);

      // Подложка
      // g.append('rect')
      //   .attr('x', gx0).attr('y', chartTop)
      //   .attr('width', chartW).attr('height', chartH)
      //   .attr('fill', '#f7f8fa').attr('stroke', '#e1e5ec').attr('stroke-width', 0.5);

      // Заливка
      g.append('path')
        .attr('d', d3.area()
          .x((d) => xs(d.t))
          .y0(chartTop + chartH)
          .y1((d) => ys(d.v))
          .curve(d3.curveMonotoneX)(dist))
        .attr('fill', 'steelblue').attr('fill-opacity', 0.3);

      // Контур
      g.append('path')
        .attr('d', d3.line()
          .x((d) => xs(d.t))
          .y((d) => ys(d.v))
          .curve(d3.curveMonotoneX)(dist))
        .attr('fill', 'none').attr('stroke', '#444').attr('stroke-width', 1.5);

      // Красная линия на avg
      g.append('line')
        .attr('x1', xs(avg)).attr('x2', xs(avg))
        .attr('y1', chartTop).attr('y2', chartTop + chartH)
        .attr('stroke', '#c00').attr('stroke-width', 1).attr('stroke-dasharray', '3,2');

      // ---- Подписи сверху: avg у пунктирной линии ----
      g.append('text')
        .attr('x', xs(avg) + 25).attr('y', chartTop - 4)
        .attr('text-anchor', 'middle').attr('font-size', 10).attr('fill', '#c00')
        .text('avg - ' + fmtDur(avg));

      // ---- Подписи снизу: min слева, max справа ----
      g.append('text')
        .attr('x', gx0).attr('y', labelBottomY)
        .attr('text-anchor', 'start').attr('font-size', 10).attr('fill', '#555')
        .text('min - ' + fmtDur(min));
      g.append('text')
        .attr('x', gx1).attr('y', labelBottomY)
        .attr('text-anchor', 'end').attr('font-size', 10).attr('fill', '#555')
        .text('max - ' + fmtDur(max));

        // Название события под графиком
      g.append('text')
        .attr('x', (gx0 + gx1) / 2).attr('y', chartBottom + 30)
        .attr('text-anchor', 'middle').attr('font-size', 10).attr('fill', '#333')
        .text(ev.event.replaceAll('_', ' '));
    });
  }

  drawTimeline();

  // ===== Списки id объектов в вершинах + фильтры над событиями =====
  function drawObjectLists() {
    const modelNodes = nodes.filter((n) => n.base && n.base.isMain);
    if (!modelNodes.length) return;

    const counts = new Map();
    modelNodes.forEach((n) => counts.set(n.id, Math.max(0, Math.round(nodeLabels[n.id] || 0))));
    const externalObjects = objectData || objectDataFromEventlog(eventlog);
    const model = buildObjectModel(modelNodes, counts, externalObjects);

    // Вершины, в которых помещается список (в том числе с циклами — над столбчатой диаграммой)
    // Размеры списка: обычные, затем уменьшенные для низких вершин
    const SIZES = [
      { ROW_H: 13, PAD_TOP: 6, BTN_W: 70, BTN_SIDE: 18, BTN_H: 14, BTN_AREA: 18, FONT: 11, BTN_FONT: 13, CNT_FONT: 10 },
      { ROW_H: 9,  PAD_TOP: 2, BTN_W: 52, BTN_SIDE: 13, BTN_H: 10, BTN_AREA: 13, FONT: 10,  BTN_FONT: 10, CNT_FONT: 8 },
      { ROW_H: 7,  PAD_TOP: 1, BTN_W: 40, BTN_SIDE: 10, BTN_H: 8,  BTN_AREA: 9,  FONT: 10,  BTN_FONT: 8,  CNT_FONT: 6 }
    ];
    // Те же условия и пропорции, что у бар-чарта цикла (см. «Добавление бар-чартов»)
    const hasBarChart = (n) => !!(cycles && cycles[n.id]) && (n.y1 - n.y0 > 40);
    const BAR_H_RATIO = 0.3, BAR_BOTTOM_GAP = 2, BAR_TOP_GAP = 3;
    const items = [];

    // Id объектов, участвующих в каждом событии (по всем типам объектов и всем вершинам события)
    const eventIds = new Map();
    modelNodes.forEach((n) => {
      const ev = n.base.event;
      if (!eventIds.has(ev)) eventIds.set(ev, new Set());
      const set = eventIds.get(ev);
      (model.nodeIds.get(n.id) || []).forEach((id) => set.add(id));
    });
    // Число связей объекта — только с объектами того же события
    const degCache = new Map();
    const degInEvent = (ev, id) => {
      if (!degCache.has(ev)) degCache.set(ev, new Map());
      const m = degCache.get(ev);
      if (!m.has(id)) m.set(id, model.degreeIn(id, eventIds.get(ev)));
      return m.get(id);
    };
    const listG = svg.append('g').attr('class', 'sankey-objlists').attr('font-family', 'sans-serif');
    modelNodes.forEach((n) => {
      // Низ области списка: у вершин с бар-чартом — над диаграммой, иначе — низ вершины
      const bottom = hasBarChart(n)
        ? n.y1 - (n.y1 - n.y0) * BAR_H_RATIO - BAR_BOTTOM_GAP - BAR_TOP_GAP
        : n.y1;
      // Берём самый крупный размер, при котором помещается хотя бы одна строка
      let sz = null, rows = 0;
      for (const cand of SIZES) {
        const r = Math.floor((bottom - n.y0 - cand.PAD_TOP - cand.BTN_AREA) / cand.ROW_H);
        if (r >= 1) { sz = cand; rows = r; break; }
      }
      if (!sz) return;
      items.push({ n, rows, bottom, sz, g: listG.append('g').attr('class', 'obj-list'), pages: 1, pageShown: 0 });
    });
    if (!items.length) return;

    const st = {
      degree: o2oPersist.degree,   // событие -> выбранное число связей (или отсутствует = все)
      search: o2oPersist.search,   // событие -> строка поиска
      page: o2oPersist.page,       // id вершины -> номер страницы
      hover: null,         // { id, nodeId, slot } — id под курсором
      sel: o2oPersist.sel, // { id, nodeId, slot } — id, зафиксированный кликом
      focus: null,         // sel || hover: от него считаются связи
      rel: null,           // Set связанных с hover.id
      timer: null
    };
    let chord = null; // мини-диаграмма связей (создаётся ниже)
    let infoPanel = null; // панель атрибутов сверху (создаётся ниже)
    const expandedRows = new Set(); // id раскрытых кликом строк панели (показаны все атрибуты)
    let panelFocusId = null;        // для какого объекта сейчас построена панель

    const computeList = (n) => {
      let ids = model.nodeIds.get(n.id) || [];
      // При наведении на id показываем всё его окружение (сам объект + все связанные),
      // фильтры по числу связей и поиск на это время не применяются
      if (st.rel) return ids.filter((id) => st.rel.has(id));
      const ev = n.base.event;
      const dg = st.degree.get(ev);
      if (dg !== undefined) ids = ids.filter((id) => degInEvent(ev, id) === dg);
      const q = (st.search.get(ev) || '').trim().toLowerCase();
      if (q) ids = ids.filter((id) => id.toLowerCase().includes(q));
      return ids;
    };

    function renderList(it) {
      const { n, rows, g, sz } = it;
      const { ROW_H, PAD_TOP, BTN_W, BTN_SIDE, BTN_H } = sz;
      const all = computeList(n);
      const pinned = st.focus && st.focus.nodeId === n.id;
      const slots = Array(rows).fill(null);

      if (pinned) {
        // Наведённый id остаётся на своём месте, остальные — только связанные с ним
        const others = all.filter((id) => id !== st.focus.id);
        const cap = Math.max(1, rows - 1);
        it.pages = Math.max(1, Math.ceil(others.length / cap));
        it.pageShown = Math.min(st.page.get(n.id) || 0, it.pages - 1);
        const slice = others.slice(it.pageShown * cap, it.pageShown * cap + cap);
        const hs = Math.min(st.focus.slot, rows - 1);
        slots[hs] = st.focus.id;
        let k = 0;
        for (let i = 0; i < rows && k < slice.length; i++) if (i !== hs) slots[i] = slice[k++];
      } else {
        it.pages = Math.max(1, Math.ceil(all.length / rows));
        it.pageShown = Math.min(st.page.get(n.id) || 0, it.pages - 1);
        all.slice(it.pageShown * rows, it.pageShown * rows + rows).forEach((id, i) => { slots[i] = id; });
      }

      g.selectAll('text.obj-id')
        .data(slots.map((id, i) => ({ id, i })), (d) => d.i)
        .join((enter) => enter.append('text')
          .attr('class', 'obj-id')
          .attr('text-anchor', 'end')
          .attr('font-size', sz.FONT)
          .style('user-select', 'none')
          .on('mouseenter', (event, d) => {
            if (!d.id) return;
            clearTimeout(st.timer);
            setHover({ id: d.id, nodeId: n.id, slot: d.i });
          })
          .on('mouseleave', () => {
            clearTimeout(st.timer);
            st.timer = setTimeout(() => setHover(null), 80);
          })
          .on('click', (event, d) => {
            if (!d.id) return;
            event.stopPropagation();
            clearTimeout(st.timer);
            if (st.sel && st.sel.id === d.id) {
              // повторный клик по выбранному id снимает фиксацию
              st.sel = null;
              st.hover = { id: d.id, nodeId: n.id, slot: d.i };
            } else {
              st.sel = { id: d.id, nodeId: n.id, slot: d.i };
              st.hover = null;
            }
            o2oPersist.sel = st.sel;
            updateFocus();
          }))
        .attr('x', n.x1 - 6)
        .attr('y', (d) => n.y0 + PAD_TOP + d.i * ROW_H + sz.FONT - 1)
        .attr('pointer-events', (d) => (d.id ? 'all' : 'none'))
        .style('cursor', (d) => (d.id ? 'pointer' : 'default'))
        .attr('fill', (d) => (st.focus && d.id === st.focus.id ? '#c00' : '#222'))
        .attr('font-weight', (d) => (st.focus && d.id === st.focus.id ? 'bold' : 'normal'))
        .attr('text-decoration', (d) => (st.sel && d.id === st.sel.id ? 'underline' : null))
        .text((d) => d.id || '');

      // Пустой список
      g.selectAll('text.obj-empty')
        .data(all.length === 0 ? [1] : [])
        .join('text')
        .attr('class', 'obj-empty')
        .attr('x', n.x1 - 6).attr('y', n.y0 + PAD_TOP + sz.FONT - 1)
        .attr('text-anchor', 'end').attr('font-size', sz.CNT_FONT).attr('font-style', 'italic').attr('fill', '#777')
        .text('no ids');

      // Кнопки «назад» / «дальше» и счётчик страниц
      if (!it.btn) {
        const go = (dir) => {
          if (it.pages > 1) {
            st.page.set(n.id, (it.pageShown + dir + it.pages) % it.pages);
            renderList(it);
          }
        };
        const mkBtn = (parent, x, label, title, dir) => {
          const b = parent.append('g').attr('transform', `translate(${x},0)`)
            .on('click', (event) => { event.stopPropagation(); go(dir); });
          b.append('title').text(title);
          b.append('rect').attr('width', BTN_SIDE).attr('height', BTN_H).attr('rx', 3)
            .attr('fill', '#fff').attr('stroke', '#777');
          b.append('text').attr('x', BTN_SIDE / 2).attr('y', BTN_H - 3).attr('text-anchor', 'middle')
            .attr('font-size', sz.BTN_FONT).attr('fill', '#222')
            .style('pointer-events', 'none').style('user-select', 'none').text(label);
          return b;
        };
        it.btn = g.append('g')
          .attr('class', 'obj-pager')
          .attr('transform', `translate(${n.x1 - 6 - BTN_W},${it.bottom - BTN_H - 3})`);
        it.btnPrev = mkBtn(it.btn, 0, '‹', 'Previous ids', -1);
        it.btnNext = mkBtn(it.btn, BTN_W - BTN_SIDE, '›', 'Next ids', 1);
        it.btnText = it.btn.append('text').attr('x', BTN_W / 2).attr('y', BTN_H - 3.5)
          .attr('text-anchor', 'middle').attr('font-size', sz.CNT_FONT).attr('fill', '#222')
          .style('pointer-events', 'none').style('user-select', 'none');
      }
      const active = it.pages > 1;
      [it.btnPrev, it.btnNext].forEach((b) => b.style('cursor', active ? 'pointer' : 'default').attr('opacity', active ? 1 : 0.4));
      it.btnText.text(`${it.pageShown + 1}/${it.pages}`);
    }

    function renderAll() { items.forEach(renderList); }

    function updateFocus() {
      st.focus = st.sel || st.hover;
      st.rel = st.focus ? model.related(st.focus.id) : null;
      if (chord) chord.highlight(st.focus ? st.focus.id : null);
      renderInfoPanel();
      renderAll();
    }

    // Панель сверху: атрибуты выбранного объекта и ВСЕ атрибуты связанных с ним объектов
    function renderInfoPanel() {
      if (!infoPanel) return;
      const prevTop = infoPanel.scrollTop;
      infoPanel.textContent = '';
      if (!o2oVisible || !st.focus) {
        infoPanel.style.display = 'none';
        expandedRows.clear(); panelFocusId = null;
        return;
      }
      const fid = st.focus.id;
      // Раскрытые строки и прокрутка сбрасываются, только когда выбран другой объект
      const sameFocus = panelFocusId === fid;
      if (!sameFocus) { expandedRows.clear(); panelFocusId = fid; }
      const num = (x) => +String(x).replace(/\D/g, '');
      const rel = Array.from(model.related(fid)).filter((id) => id !== fid && typeOf.has(id));
      const members = new Set([fid, ...rel]);
      const lvl = (id) => {
        const i = O2O_TYPE_ORDER.indexOf(typeOf.get(id));
        return i < 0 ? O2O_TYPE_ORDER.length : i;
      };
      const byId = (a, b) => (num(a) - num(b)) || a.localeCompare(b);
      // Родитель объекта — связанные с ним объекты ближайшего верхнего уровня, которые есть в панели
      // (у товара — заказ; если заказа нет, то посылка). Объект без родителя становится корнем.
      const children = new Map();
      const hasParent = new Set();
      members.forEach((id) => {
        let parents = [];
        for (let l = lvl(id) - 1; l >= 0 && !parents.length; l--) {
          parents = Array.from(model.neighbors(id)).filter((o) => members.has(o) && lvl(o) === l);
        }
        parents.forEach((pid) => {
          if (!children.has(pid)) children.set(pid, []);
          children.get(pid).push(id);
          hasParent.add(id);
        });
      });
      children.forEach((arr) => arr.sort(byId));
      const roots = Array.from(members).filter((id) => !hasParent.has(id)).sort((a, b) => (lvl(a) - lvl(b)) || byId(a, b));
      // Обход сверху вниз: посылка, под ней (правее) её заказы, под каждым заказом (ещё правее) его товары
      const ids = [];
      const walk = (id, depth) => { ids.push({ id, depth }); (children.get(id) || []).forEach((c) => walk(c, depth + 1)); };
      roots.forEach((r) => walk(r, 0));
      // Один объект — одна строка: id (тип) — атрибут: значение · атрибут: значение · ...
      // Строки идут списком сверху вниз: выбранный объект первый, затем связанные
      const makeCard = ({ id, depth }) => {
        const type = typeOf.get(id) || '';
        const isFocus = id === fid;
        const expanded = expandedRows.has(id);
        const row = document.createElement('div');
        // Клик по строке: если атрибуты не умещаются, строка увеличивается по высоте и показывает все; повторный клик сворачивает
        row.addEventListener('click', () => {
          if (expandedRows.has(id)) expandedRows.delete(id); else expandedRows.add(id);
          renderInfoPanel();
        });
        Object.assign(row.style, {
          flex: '0 0 auto', boxSizing: 'border-box', cursor: 'pointer',
          whiteSpace: expanded ? 'normal' : 'nowrap', overflow: expanded ? 'visible' : 'hidden',
          textOverflow: expanded ? 'clip' : 'ellipsis', overflowWrap: 'anywhere',
          marginLeft: depth * O2O_PANEL.indent + 'px', padding: '1px 6px', fontSize: (isFocus ? O2O_PANEL.focusFont : O2O_PANEL.font) + 'px', lineHeight: '1.3',
          background: isFocus ? '#fff1f1' : '#fff', border: '1px solid ' + (isFocus ? '#c00' : '#ddd'),
          borderLeft: '5px solid ' + (O2O_TYPE_COLORS[type] || '#bbb')
        });
        const attrs = getObjectAttributes(id, type, externalObjects);
        if (depth > 0) {
          const arrow = document.createElement('span');
          arrow.textContent = '↳ ';
          arrow.style.color = '#999';
          row.appendChild(arrow);
        }
        const head = document.createElement('b');
        head.textContent = `${id}`;
        if (isFocus) head.style.color = '#c00';
        row.appendChild(head);
        if (isFocus) row.dataset.focus = '1';
        row.appendChild(document.createTextNode(' — ' + attrs.map(([k, v]) => `${k}: ${v}`).join(' ; ')));
        row.title = `${id} (${type})\n` + attrs.map(([k, v]) => `${k}: ${v}`).join('\n');
        return row;
      };
      ids.slice(0, O2O_PANEL.maxCards).forEach((entry) => infoPanel.appendChild(makeCard(entry)));
      if (ids.length > O2O_PANEL.maxCards) {
        const more = document.createElement('div');
        more.style.cssText = `flex:0 0 auto;padding:1px 8px;font-size:${O2O_PANEL.font}px;color:#777;white-space:nowrap`;
        more.textContent = `+${ids.length - O2O_PANEL.maxCards} more`;
        infoPanel.appendChild(more);
      }
      infoPanel.style.display = 'flex';
      // При простом наведении панель пропускает мышь (иначе она перекрыла бы id под курсором и мигала);
      // после клика по id панель можно прокручивать по вертикали
      infoPanel.style.pointerEvents = st.sel ? 'auto' : 'none';
      // Если выбранный объект глубоко в дереве — прокручиваем так, чтобы он был виден
      infoPanel.scrollTop = 0;
      const fr = infoPanel.querySelector('[data-focus="1"]');
      if (sameFocus) {
        infoPanel.scrollTop = prevTop; // клик по строке не должен сбрасывать прокрутку
      } else if (fr) {
        const top = fr.offsetTop - infoPanel.offsetTop;
        if (top + fr.offsetHeight > infoPanel.clientHeight) infoPanel.scrollTop = Math.max(0, top - infoPanel.clientHeight / 2);
      }
    }

    // Наведение работает, только пока ничего не зафиксировано кликом
    function setHover(h) {
      if (st.sel) return;
      const same = (!h && !st.hover) ||
        (h && st.hover && h.id === st.hover.id && h.nodeId === st.hover.nodeId && h.slot === st.hover.slot);
      if (same) return;
      st.hover = h;
      updateFocus();
    }

    // ---- Фильтры над событиями ----
    const eventsMap = d3.group(items, (it) => it.n.base.event);
    const topY = d3.min(nodes, (n) => n.y0);
    const ctrlY = Math.max(2, topY - 30);
    const ctrl = svg.append('g').attr('class', 'sankey-obj-controls');

    eventsMap.forEach((evItems, event) => {
      const x0 = d3.min(evItems, (it) => it.n.x0);
      const x1 = d3.max(evItems, (it) => it.n.x1);
      const w = Math.max(100, x1 - x0);
      const cx = (x0 + x1) / 2;

      // Варианты фильтра — числа связей внутри события (по всем его вершинам)
      const degs = new Set();
      (eventIds.get(event) || []).forEach((id) => degs.add(degInEvent(event, id)));
      const degList = Array.from(degs).sort((a, b) => a - b);

      const fo = ctrl.append('foreignObject')
        .attr('x', cx - w / 2).attr('y', Math.max(0, ctrlY - 22)).attr('width', w).attr('height', 46);
      const box = fo.append('xhtml:div')
        .style('display', 'flex').style('flex-direction', 'column').style('justify-content', 'flex-end')
        .style('height', '46px').style('box-sizing', 'border-box').style('padding', '0 2px');
      // Пояснение над выпадающим списком (в две строки, полный текст — в подсказке)
      box.append('xhtml:div')
        .attr('title', O2O_LINKS_LABEL.replace(/\n/g, ' ')).text(O2O_LINKS_LABEL)
        .style('white-space', 'pre').style('text-overflow', 'ellipsis')
        .style('font-size', '9px').style('line-height', '10px').style('max-height', '20px')
        .style('overflow', 'hidden').style('color', '#444').style('padding-bottom', '1px');
      const row = box.append('xhtml:div')
        .style('display', 'flex').style('gap', '3px').style('align-items', 'center').style('height', '24px');

      const resetPages = () => evItems.forEach((it) => st.page.set(it.n.id, 0));

      const sel = row.append('xhtml:select')
        .attr('title', 'Number of links with other objects of this event')
        .style('flex', '0 0 46%').style('min-width', '0').style('height', '22px').style('font-size', '11px');
      sel.append('xhtml:option').attr('value', '').text('o2o-links');
      degList.forEach((dg) => sel.append('xhtml:option').attr('value', dg).text(dg));
      if (st.degree.has(event) && !degList.includes(st.degree.get(event))) st.degree.delete(event);
      sel.property('value', st.degree.has(event) ? String(st.degree.get(event)) : '');
      sel.on('change', function () {
        if (this.value === '') st.degree.delete(event); else st.degree.set(event, +this.value);
        resetPages();
        renderAll();
      });

      row.append('xhtml:input')
        .attr('type', 'text').attr('placeholder', 'id').attr('title', 'Search object id')
        .style('flex', '1 1 0').style('min-width', '0').style('height', '20px')
        .style('box-sizing', 'border-box').style('font-size', '11px')
        .property('value', st.search.get(event) || '')
        .on('input', function () {
          st.search.set(event, this.value);
          resetPages();
          renderAll();
        });
    });

    // ---- Мини-диаграмма связей объектов (рядом с мини-картой) ----
    const typeOf = new Map();
    modelNodes.forEach((n) => (model.nodeIds.get(n.id) || []).forEach((id) => typeOf.set(id, n.base.objType)));
    const chordEdges = [];
    typeOf.forEach((_, id) => model.neighbors(id).forEach((o) => { if (id < o && typeOf.has(o)) chordEdges.push([id, o]); }));
    // Хавер/клик по объекту на хорде работают как по id в списках (только id может не быть в списке — тогда списки фильтруются по его связям)
    const fromChord = (id) => ({ id, nodeId: null, slot: 0 });
    chord = createChordDiagram({
      objects: Array.from(typeOf, ([id, type]) => ({ id, type })),
      edges: chordEdges,
      getAttrs: (id, type) => getObjectAttributes(id, type, externalObjects),
      onHover: (id) => {
        clearTimeout(st.timer);
        if (!id) { st.timer = setTimeout(() => setHover(null), 80); } else setHover(fromChord(id));
      },
      onClick: (id) => {
        clearTimeout(st.timer);
        if (st.sel && st.sel.id === id) { st.sel = null; st.hover = fromChord(id); }
        else { st.sel = fromChord(id); st.hover = null; }
        o2oPersist.sel = st.sel;
        updateFocus();
      },
      shiftTarget: svgRef.current && svgRef.current.parentNode
    });

    // ---- Флажок «display o2o-relations» рядом с кнопкой DFG ----
    const applyVisibility = () => {
      if (chord) chord.setVisible(o2oVisible);
      listG.style('display', o2oVisible ? null : 'none');
      ctrl.style('display', o2oVisible ? null : 'none');
      if (!o2oVisible) {
        clearTimeout(st.timer);
        st.sel = null; st.hover = null; o2oPersist.sel = null;
        updateFocus();
      }
    };

    document.querySelectorAll('.o2o-toggle, .o2o-bar').forEach((el) => el.remove());
    // Верхняя полоса: флажок + панель атрибутов правее него (до правого края окна)
    const bar = document.createElement('div');
    bar.className = 'o2o-bar';
    Object.assign(bar.style, {
      position: 'fixed', top: O2O_PANEL.top + 'px', left: 'calc(15.5vw + 562px)', right: '8px', zIndex: '1100',
      display: 'flex', alignItems: 'flex-start', gap: '8px', pointerEvents: 'none'
    });
    const toggle = document.createElement('label');
    toggle.className = 'o2o-toggle';
    Object.assign(toggle.style, {
      flex: '0 0 auto', marginTop: '6px', whiteSpace: 'nowrap', pointerEvents: 'auto',
      padding: '4px 8px', backgroundColor: '#eee', border: '1px solid #ccc',
      cursor: 'pointer', fontSize: '14px', display: 'flex', alignItems: 'center', gap: '5px',
      userSelect: 'none'
    });
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = o2oVisible;
    cb.style.cursor = 'pointer';
    cb.addEventListener('change', () => { o2oVisible = cb.checked; applyVisibility(); });
    toggle.appendChild(cb);
    toggle.appendChild(document.createTextNode('display o2o-relations'));
    bar.appendChild(toggle);
    infoPanel = document.createElement('div');
    infoPanel.className = 'o2o-info-panel';
    Object.assign(infoPanel.style, {
      flex: '1 1 0', minWidth: '0', height: O2O_PANEL.height + 'px', display: 'none', flexDirection: 'column', gap: '2px',
      overflowY: 'auto', overflowX: 'hidden', boxSizing: 'border-box',
      padding: '2px', background: 'rgba(255,255,255,0.96)', border: '1px solid #ccc',
      pointerEvents: 'auto', scrollbarWidth: 'thin'
    });
    bar.appendChild(infoPanel);
    document.body.appendChild(bar);

    applyVisibility();
    updateFocus();
  }

  drawObjectLists();

  function intern(value) {
    return value !== null && typeof value === "object"
      ? value.valueOf()
      : value;
  }

  function getGradient(x1, x2, y1, y2) {
    var defs = svg.append("defs");

    var gradient = defs.append("linearGradient")
      .attr("id", "svgGradient")
      // .attr("gradientUnits", "userSpaceOnUse")
      .attr("x1", "0%")
      .attr("x2", "0%")
      .attr("y1", "0%")
      .attr("y2", "100%");

    gradient.append("stop")
      // .attr('class', 'end')
      .attr("offset", "40%")
      .attr("stop-color", blueColor)
      .attr("stop-opacity", 1);
      
    gradient.append("stop")
      // .attr('class', 'end')
      .attr("offset", "80%")
      .attr("stop-color", greenColor)
      .attr("stop-opacity", 1);
  }

  function customAlign(node) {
    const nodeName = node.id.split(" ")[0]; // Берём только первую часть (например, "reorder_item")
  
    let k = 0;
    for (const column of columns[0]) {
      if (nodeName === column) {
        node.depth = k;
        return k;
      }
      k += 1;
    }
  
    return node.depth;
  }
  
  Object.assign(svg.node(), { scales: { color } });

  window.sankey = { nodes, links };

  function createMiniMapWithLinks() {
    // 1. Получаем данные из глобальной переменной (которую мы сохранили ранее)
    const { nodes, links } = window.sankey || {};
    
    if (!nodes || !links) {
      console.warn("Данные для миниатюры не найдены");
      return;
    }
  
    // 2. Фильтрация данных
    const validNodes = nodes.filter(node => 
      node.id && 
      !node.id.toLowerCase().includes('col') &&
      typeof node.x0 === 'number'
    );
  
    const validLinks = links.filter(link => 
      link.source && 
      link.target &&
      !link.target.id.toLowerCase().includes('col') &&
      typeof link.source.x0 === 'number' &&
      typeof link.target.x0 === 'number'
    );
  
    if (validNodes.length === 0 || validLinks.length === 0) {
      console.warn("Недостаточно данных для миниатюры", {
        nodes: validNodes.length,
        links: validLinks.length
      });
      return;
    }

    // 3. Удаляем старую миниатюру
    d3.select(svgRef.current.parentNode)
      .selectAll('.mini-map-with-links')
      .remove();
  
    // 3. Создаем контейнер
    const miniMap = d3.select(svgRef.current.parentNode)
      .append('div')
      .attr('class', 'mini-map-with-links')
      .style('position', 'fixed')
      .style('left', '230px')
      .style('top', '-76px')
      .style('width', '400px')
      .style('height', '240px')
      .style('z-index', '999') // Ниже других элементов
      .style('pointer-events', 'auto'); // Пропускает клики сквозь миниатюру
  
    const miniSvg = miniMap.append('svg')
      .attr('width', '100%')
      .attr('height', '100%');
  
    // 4. Масштабирование
    const padding = 85;
    const xScale = d3.scaleLinear()
      .domain([d3.min(validNodes, d => d.x0), d3.max(validNodes, d => d.x1)])
      .range([padding, 400 - padding]);
  
    const yScale = d3.scaleLinear()
      .domain([d3.min(validNodes, d => d.y0), d3.max(validNodes, d => d.y1)])
      .range([padding, 300 - padding]);
  
    // 5. Отрисовка СВЯЗЕЙ ПЕРВЫМИ (чтобы узлы были сверху)
    miniSvg.selectAll('.mini-link')
      .data(validLinks)
      .join('path')
      .attr('class', 'mini-link')
      .attr('d', d => {
        const sourceY = (d.source.y0 + d.source.y1) / 2;
        const targetY = (d.target.y0 + d.target.y1) / 2;
        return d3.linkHorizontal()({
          source: [xScale(d.source.x0), yScale(sourceY)],
          target: [xScale(d.target.x0), yScale(targetY)]
        });
      })
      .attr('stroke', d => {
        if (d.source.id.includes('pass_')) {
          return 'none';
        } else {
          return '#999';
        }
      })
      .attr('stroke-width', 3)
      .attr('fill', d => {
        if (d.target.id.includes('pass_')) {
          return '#060b26';
        } else {
          return 'none';
        }
      });
  
    // 6. Отрисовка узлов
    const nodeRects = miniSvg.selectAll('.mini-node')
      .data(validNodes)
      .join('rect')
      .attr('class', 'mini-node')
      .attr('data-id', d => d.id)
      .attr('x', d => xScale(d.x0))
      .attr('y', d => yScale(d.y0))
      .attr('width', d => Math.max(3, xScale(d.x1) - xScale(d.x0)))
      .attr('height', d => Math.max(3, yScale(d.y1) - yScale(d.y0)))
      .attr('fill', d => {
        if (d.id.includes('pass_')) {
          return 'none';
        } else if (d.id.includes('🔁') && d.id.includes(' item')) {
          return d.id.includes('pas') ? lightRedColor.copy({opacity: 0.2}) : redCycleColor.copy({opacity: 1.2});
        } else if (d.id.includes('🔁') && d.id.includes(' order')) {
          return d.id.includes('pas') ? lightYellowColor.copy({opacity: 0.5}) : yellowCycleColor.copy({opacity: 1.2});
        } else if (d.id.includes('🔁') && d.id.includes(' package') && !d.id.includes('pass_')) {
          return d.id.includes('pas') ? lightGreyColor.copy({opacity: 0.1}) : d3.rgb(64, 64, 64).copy({opacity: 1.2});
        } else if (d.id.includes('item_pas')) {
          return lightRedColor.copy({opacity: 0.2});
        } else if (d.id.includes(' item')) {
          return redColor;
        }
        if (d.id.includes('order_pas')) {
          return lightYellowColor.copy({opacity: 0.2});
        } else if (d.id.includes(' order')) {
          return yellowColor;
        }
        if (d.id.includes('package_pas') && !d.id.includes('pass_')) {
          return lightGreyColor.copy({opacity: 0.1});
        } else if (d.id.includes(' package')) {
          return greyColor.copy({opacity: 1.2});;
        }
        return greyColor;
      })
      .attr('stroke', d => {
        if (d.id.includes('pass_')) {
          return '#060b26';
        } else if (d.id.includes('🔁') && !d.id.includes('pas')) {
          return cycleColor;
        } else {
          return '#333';
        }
      })
      .style("stroke-width", d => { return d.id.includes('🔁') && !d.id.includes('pas') ? 2 : 1}) // inner paddind node and links
      .on('click', (event, d) => {
        const mainSvgNode = svgRef.current.querySelector(`rect[data-id="${d.id}"]`);
        if (mainSvgNode) {
          const bbox = mainSvgNode.getBoundingClientRect();
          const scrollLeft = window.scrollX + bbox.left - 100; // -100 — небольшой отступ слева
          window.scrollTo({
            left: scrollLeft,
            top: window.scrollY,
            behavior: 'smooth'
          });
        } else {
          console.warn("Не найдена вершина на основной диаграмме:", d.id);
        }
      });

      nodeRects.filter(item => !item.id.includes('pas'))
      .on('mouseenter', (event, d) => {
        const mainNode = svgRef.current.querySelector(`rect[data-id="${d.id}"]`);
        if (mainNode) {
          mainNode.classList.add('highlighted');
        }

        // Подсветка в DFG-графе
        const dfgNode = document.querySelector(`.dfg-container g[data-id*="${d.id}"]`);
        if (dfgNode) {
          dfgNode.classList.add('highlighted-dfg');
        }
      })
      .on('mouseleave', (event, d) => {
        const mainNode = svgRef.current.querySelector(`rect[data-id="${d.id}"]`);
        if (mainNode) {
          mainNode.classList.remove('highlighted');
        }

        // Убрать подсветку в DFG-графе
        const dfgNode = document.querySelector(`.dfg-container g[data-id*="${d.id}"]`);
        if (dfgNode) {
          dfgNode.classList.remove('highlighted-dfg');
        }
      });
      
      nodeRects.append('title')
      .text(d => !d.id.includes('pas') ? d.id : '');
  }

  function drawGroupBorders() {
    // Фильтруем узлы, исключая 'pas' и 'col'
    const filteredNodes = nodes.filter(node => 
      !node.id.includes('pas') && !node.id.includes('col')
    );
  
    // Группируем по глубине (колонкам)
    const groups = d3.group(filteredNodes, d => d.depth);
    
    groups.forEach((groupNodes, depth) => {
      if (groupNodes.length === 0) return;
      
      // Границы группы
      const x0 = d3.min(groupNodes, d => d.x0) - 3;  // Отступ
      const x1 = d3.max(groupNodes, d => d.x1) + 3;
      const y0 = d3.min(groupNodes, d => d.y0) - 3;
      const y1 = d3.max(groupNodes, d => d.y1) + 3;
      
      // Создаем обводку
      svg.append("rect")
        .attr("x", x0)
        .attr("y", y0)
        .attr("width", x1 - x0)
        .attr("height", y1 - y0)
        // .attr("rx", 12)  // Скругление углов
        // .attr("ry", 12)
        .attr("fill", "none")
        .attr("stroke", "#555")  // Цвет обводки
        .attr("stroke-width", 2)
        //.attr("stroke-dasharray", "4,4")
        .style("pointer-events", "none")
        .raise();  // Выводим на верхний уровень
    });
  }

  function createDFGGraph(dfgNodes, dfgLinks, svgRef) {
    // Очищаем контейнер
    d3.select(svgRef.current.parentNode).selectAll('.dfg-container').remove();
    
    // Создаём контейнер для графа
    const container = d3.select(svgRef.current.parentNode)
        .append('div')
        .attr('class', 'dfg-container')
        .style('position', 'fixed')
        .style('left', '0')
        .style('top', '0')
        .style('width', '18vw')
        .style('height', '101vh')
        .style('overflow', 'auto')
        .style('z-index', '999');
    
    // Добавляем заголовки групп перед графами
    const groupTitles = container.append('div')
        .attr('class', 'group-titles')
        .style('display', 'flex')
        .style('justify-content', 'space-around')
        .style('padding', '5px 0');

    // Получаем уникальные группы
    const groups = Array.from(new Set(dfgNodes.map(d => d.group)));

    // Добавляем заголовки для каждой группы
    groups.forEach(group => {
        groupTitles.append('div')
            .attr('class', `group-title ${group}`)
            .style('color', getColorForGroup(group))
            .style('font-weight', 'bold')
            .style('font-size', '14px')
            .text(group.toUpperCase());
    });

    // Добавляем SVG элемент для graphviz
    const svg = container.append('svg')
        .attr('width', '18vw')
        .style('min-width', '18vw')
        .attr('height', '101%');

    // Генерируем DOT-код с кластерами для каждого уровня
    let dot = 'digraph {\n';
    dot += '  bgcolor="#FAFAFA";\n';
    dot += '  rankdir=TB;\n';
    dot += '  ranksep=0.2;\n';
    dot += '  nodesep=0.1;\n';
    dot += '  node [shape=circle, style=filled, fontname="Arial", fontsize=10];\n';
    dot += '  edge [fontname="Arial", fontsize=8];\n';
    dot += '  compound=true;\n';
    dot += '  overlap=false;\n'; // Важно для предотвращения наложений
    dot += '  splines=true;\n';  // Используем кривые для связей

    // Настройки для петель
    dot += '  node [fixedsize=true];\n';
    dot += '  edge [dir=none];\n'; // Для петель

    // Группируем узлы по уровням (первая часть ID)
    const levelGroups = d3.group(dfgNodes, d => d.id.split('_').slice(0, -1).join('_'));
    
    // Создаём кластеры для каждого уровня
    levelGroups.forEach((nodes, levelName) => {
        dot += `  subgraph cluster_${levelName} {\n`;
        dot += '    style="rounded,filled";\n';
        dot += '    color=lightgray;\n';
        dot += '    fillcolor="#f0f0f0";\n';
        dot += '    margin=5;\n';
        dot += '    padding=0;\n';
        dot += `    label=<<b>${levelName.replaceAll('_', ' ')}</b>>;\n`;
        dot += '    fontsize=16;\n';
        dot += '    labelloc=t;\n';
        dot += '    penwidth=1;\n';
        dot += '    pencolor="#cccccc";\n';
        dot += '    rounded=true;\n';
        
        // Добавляем узлы в кластер
        nodes.forEach(node => {
            const color = getColorForGroup(node.group);
            dot += `    "${node.id}" [label="${node.weight}", width=0.8, height=0.8, fontsize=14, fillcolor="${color}"];\n`; // Увеличиваем базовый размер узлов
            //dot += `    "${node.id}" [label="${node.weight}", width=${0.4 + node.weight/10000}, height=${0.4 + node.weight/10000}, fillcolor="${color}"];\n`; // Увеличиваем базовый размер узлов
        });
        
        dot += '  }\n\n';
    });
    
    // Добавляем связи
    dfgLinks.forEach(link => {
        const sourceNode = dfgNodes.find(n => n.id === link.source);
        const targetNode = dfgNodes.find(n => n.id === link.target);
        const strokeColor = getColorForGroup(sourceNode.group);

        if (link.source === link.target) {
            // Настройки для петель
            dot += `  "${link.source}" -> "${link.target}" [
                label=" ${link.value} ", 
                penwidth=${4.3 + link.value/10000}, 
                fontsize=14,
                color="${strokeColor}",
                arrowhead=none,
                layer="under",
                constraint=false,
                loopangle=90,  // Угол петли
                minlen=4,      // Минимальная длина связи (увеличивает петли)
                dir=none
            ];\n`;
        } else {
            // Обычные связи
            dot += `  "${link.source}" -> "${link.target}" [
                label=" ${link.value} ", 
                fontsize=16,
                penwidth=${1.3 + link.value/10000}, 
                color="${strokeColor}",
                arrowhead=normal,  // Разные стили для разных групп
                arrowsize=0.7,             // Размер наконечника
                dir=forward
            ];\n`;
        }
    });
    
    dot += '}\n';
    
    // Инициализируем и рендерим граф
    const gv = graphviz(svg.node(), { useWorker: false })
        .width(Math.max(window.innerWidth * 0.18))
        .height(window.innerHeight)
        .zoom(false)
        .fit(true)
        .dot(dot)
        .render();

    function getColorForGroup(group) {
        const colors = {
            'item': redColor.formatHex(),
            'order': yellowColor.formatHex(), 
            'package': greyColor.formatHex()
        };
        return colors[group] || '#A5D6A7';
    }

    // Обработчики событий для узлов (остаётся без изменений)
    gv.on('end', () => {
        const allRects = svg.selectAll('g.node');
        allRects.each(function () {
            const nodeGroup = d3.select(this);
            const titleElement = nodeGroup.select('title');
            if (!titleElement.empty()) {
                const parts = titleElement.text().split('_');
                const last = parts.pop();
                const nodeId = parts.join('_') + ' ' + last;
                nodeGroup
                    .attr('data-id', nodeId)
                    .on('mouseenter', function () {
                        d3.selectAll(`rect[data-id='${nodeId}']`).classed('highlighted', true);
                    })
                    .on('mouseleave', function () {
                        d3.selectAll(`rect[data-id='${nodeId}']`).classed('highlighted', false);
                    })
                    .on('click', (event, d) => {
                        const mainSvgNode = svgRef.current.querySelector(`rect[data-id="${nodeId}"]`);
                        if (mainSvgNode) {
                            const bbox = mainSvgNode.getBoundingClientRect();
                            const scrollLeft = window.scrollX + bbox.left - 500;
                            window.scrollTo({
                                left: scrollLeft,
                                top: window.scrollY,
                                behavior: 'smooth'
                            });
                        }
                    });
            }
        });
    });    
}
  
  var dfgNodes = []
  var dfgLinks = []

  var event;
  links.forEach(link => {
    var groupId;
    if (link.source.id.includes(' item')) {
      groupId = 'item'
    } else if (link.source.id.includes(' order')) {
      groupId = 'order'
    } else {
      groupId = 'package'
    }

    if (!link.target.id.includes('col') && !link.target.id.includes('1.') && !link.target.id.includes('pas') && !link.source.id.includes('pas') && !link.target.id.includes('🔁') && !link.source.id.includes('🔁')) {
      if (link.cycle_1) {
        let sum = 0;
        for (const key in link.cycle_1) {
          sum += parseInt(key) * link.cycle_1[key];
        }
        dfgLinks.push({ source: link.source.id.split(' ')[0] + '_' + link.source.id.split(' ')[1], target: link.source.id.split(' ')[0] + '_' + link.source.id.split(' ')[1], value: sum });
        dfgLinks.push({ source: link.source.id.split(' ')[0] + '_' + link.source.id.split(' ')[1], target: link.target.id.split(' ')[0] + '_' + link.target.id.split(' ')[1], value: link.value })
      } else {
        dfgLinks.push({ source: link.source.id.split(' ')[0] + '_' + link.source.id.split(' ')[1], target: link.target.id.split(' ')[0] + '_' + link.target.id.split(' ')[1], value: link.value })
      }
      if (!dfgNodes.includes(link.source.id.split(' ')[0])) {
        dfgNodes.push({ id: link.source.id.split(' ')[0] + '_' + groupId, weight: link.source.value, group: groupId })
      }
      if (!dfgNodes.includes(link.target.id.split(' ')[0])) {
        dfgNodes.push({ id: link.target.id.split(' ')[0] + '_' + groupId, weight: link.target.value, group: groupId })
      }
    }
    if (!link.target.id.includes('col') && !link.target.id.includes('1.') && (link.target.id.includes('pas') || link.target.id.includes('🔁')) && !link.source.id.includes('pas') && !link.source.id.includes('🔁')) {
      event = link.source.id.split(' ')[0] + '_' + link.source.id.split(' ')[1];
    }
    if (!link.target.id.includes('col') && !link.target.id.includes('1.') && (link.source.id.includes('pas') || link.source.id.includes('🔁')) && !link.target.id.includes('pas') && !link.target.id.includes('🔁')) {
      if (event.split('_')[event.split('_').length - 1] === link.target.id.split(' ')[1]) {
        dfgLinks.push({ source: event, target: link.target.id.split(' ')[0] + '_' + link.target.id.split(' ')[1], value: link.value })
      }
    }
  });

  let isDFGVisible = false; // глобальная переменная-флаг

  function toggleDFGGraph() {
    const existing = document.querySelector('.dfg-container');
    if (existing) {
      existing.remove();
      isDFGVisible = false;
    } else {
      if (dfgNodes && dfgLinks) {
        createDFGGraph(dfgNodes, dfgLinks, svgRef);
      }
      isDFGVisible = true;
    }
  }

  const button = document.createElement('button');
  button.textContent = 'DFG';
  button.style.position = 'fixed';
  button.style.top = '10px';
  button.style.left = '15.5vw';
  button.style.zIndex = '1100';
  button.style.padding = '5px 5px';
  button.style.backgroundColor = '#eee';
  button.style.border = '1px solid #ccc';
  button.style.cursor = 'pointer';
  button.style.fontSize = '14px';

  button.addEventListener('click', () => {
    toggleDFGGraph();
  });
  document.body.appendChild(button);

  setTimeout(() => {
    createMiniMapWithLinks();
    drawGroupBorders();
  }, 100);
}