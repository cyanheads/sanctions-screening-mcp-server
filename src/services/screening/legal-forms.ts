/**
 * @fileoverview The words that say what kind of party a name is, not which one:
 * legal forms, ships' prefixes, and country codes. `name-reading` sets them apart
 * from a name's own words, and every pass reads them there, so a form counts the
 * same in each of its spellings. To support another spelling, add it here.
 * @module services/screening/legal-forms
 */

/**
 * Forms by canonical spelling, each with its other spellings, written as people
 * write them and folded as names are. Separate letters need no entry: `S.A.L.`
 * reads as `sal`.
 *
 * The spellings on one row are one form, so strict matching equates them. They
 * come from alias pairs of one designation that differ only in the form's
 * spelling, and from the ISO 20275 code list for the names in full. Forms the
 * lists pair only as a translation or a re-registration stay apart: JSC, PJSC,
 * OJSC, and CJSC are four, LLC and Ltd two, Company and Corporation two.
 */
export const FORM_SPELLINGS: Readonly<Record<string, readonly string[]>> = {
  // English
  ltd: ['limited'],
  co: ['company', 'kompaniya', 'компания'],
  corp: ['corporation'],
  inc: ['incorporated'],
  llp: ['limited liability partnership'],
  lp: ['limited partnership'],
  plc: ['public limited company'],
  pte: ['pvt'],
  psc: ['public shareholding company'],
  jv: ['joint venture'],
  // Russian, in English, transliteration, and Cyrillic
  llc: [
    'limited liability company',
    'limited liability corporation',
    'limited liability',
    'ooo',
    'obshchestvo s ogranichennoi otvetstvennostyu',
    'obshchestvo s ogranichennoy otvetstvennostyu',
    'obschestvo s ogranichennoi otvetstvennostyu',
    'obschestvo s ogranichennoy otvetstvennostyu',
    'obshchestvo s ogranichennoi otvetstvennostiu',
    'obshchestvo s ogranichennoy otvetstvennostiu',
    'obschestvo s ogranichennoi otvetstvennostiu',
    'obschestvo s ogranichennoy otvetstvennostiu',
    "obshchestvo s ogranichennoi otvetstvennost'yu",
    "obshchestvo s ogranichennoy otvetstvennost'yu",
    "obschestvo s ogranichennoi otvetstvennost'yu",
    "obschestvo s ogranichennoy otvetstvennost'yu",
    'obshchestvo s ogranichennoi otvetstvennostiyu',
    'obshchestvo s ogranichennoy otvetstvennostiyu',
    'obshchestvo ogranichennoi otvetstvennostyu',
    'obshchestvo ogranichennoy otvetstvennostyu',
    'obschestvo ogranichennoi otvetstvennostyu',
    'obschestvo ogranichennoy otvetstvennostyu',
    'ооо',
    'общество с ограниченной ответственностью',
    // As the lists also publish it, the preposition a Latin `c` (U+0063).
    'общество c ограниченной ответственностью',
  ],
  jsc: [
    'joint stock company',
    'non-public joint stock company',
    'ao',
    'aktsionernoe obshchestvo',
    'aktsionernoye obshchestvo',
    'aktsionernoe obschestvo',
    'aktsionernoye obschestvo',
    'ао',
    'акционерное общество',
    'непубличное акционерное общество',
  ],
  pjsc: [
    'public joint stock company',
    'pao',
    'publichnoe aktsionernoe obshchestvo',
    'publichnoye aktsionernoye obshchestvo',
    'publichnoe aktsionernoe obschestvo',
    'publichnoye aktsionernoe obschestvo',
    'publichnoye aktsionernoye obschestvo',
    'publichnoye joint stock company',
    'пао',
    'публичное акционерное общество',
  ],
  ojsc: [
    'open joint stock company',
    'oao',
    'otkrytoe aktsionernoe obshchestvo',
    'otkrytoye aktsionernoye obshchestvo',
    'otkrytoe aktsionernoe obschestvo',
    'otkrytoye aktsionernoe obschestvo',
    'otkrytoye aktsionernoye obschestvo',
    'оао',
    'открытое акционерное общество',
  ],
  cjsc: [
    'closed joint stock company',
    'zao',
    'zakrytoe aktsionernoe obshchestvo',
    'zakrytoye aktsionernoye obshchestvo',
    'zakrytoe aktsionernoe obschestvo',
    'zakrytoye aktsionernoe obschestvo',
    'zakrytoye aktsionernoye obschestvo',
    'зао',
    'закрытое акционерное общество',
  ],
  fgup: [
    'fsue',
    'federal state unitary enterprise',
    'фгуп',
    'федеральное государственное унитарное предприятие',
  ],
  gup: ['state unitary enterprise', 'гуп', 'государственное унитарное предприятие'],
  fgbu: [
    'фгбу',
    'federal state budgetary institution',
    'federal state budgetary scientific institution',
    'federal state budgetary educational institution',
    'federal state budgetary enterprise',
    'федеральное государственное бюджетное учреждение',
    'федеральное государственное бюджетное научное учреждение',
    'федеральное государственное бюджетное образовательное учреждение',
  ],
  ano: [
    'autonomous non-commercial organization',
    'autonomous noncommercial organization',
    'autonomous non-commercial organisation',
    'ано',
    'автономная некоммерческая организация',
  ],
  nko: [
    'non-commercial organization',
    'noncommercial organization',
    'non-commercial organisation',
    'нко',
    'некоммерческая организация',
  ],
  tov: ['тов', 'товариство з обмеженою відповідальністю'],
  тоо: ['товарищество с ограниченной ответственностью'],
  // German and Dutch
  gmbh: ['gesellschaft mit beschränkter Haftung'],
  ag: ['Aktiengesellschaft'],
  kg: ['Kommanditgesellschaft'],
  ohg: ['offene handelsgesellschaft'],
  ev: ['eingetragener verein'],
  bv: ['besloten vennootschap'],
  nv: ['naamloze vennootschap'],
  'commanditaire vennootschap': [],
  bvba: ['besloten vennootschap met beperkte aansprakelijkheid'],
  vzw: ['vereniging zonder winstoogmerk'],
  // Romance
  sa: [
    'sociedad anónima',
    'société anonyme',
    'sociedade anônima',
    'societate pe acțiuni',
    'societatea pe acțiuni',
  ],
  sarl: ['société à responsabilité limitée'],
  sas: ['société par actions simplifiée', 'sociedad por acciones simplificada'],
  sca: ['société en commandite par actions'],
  scs: ['société en commandite simple'],
  asbl: ['association sans but lucratif'],
  sprl: ['société privée à responsabilité limitée'],
  srl: [
    'S. de R.L.',
    'sociedad de responsabilidad limitada',
    'società a responsabilità limitata',
    'societate cu răspundere limitată',
    'societatea cu răspundere limitată',
  ],
  sl: ['sociedad limitada'],
  spa: ['società per azioni', 'société par actions'],
  ltda: ['limitada', 'sociedade limitada'],
  sapi: ['sociedad anónima promotora de inversión'],
  cv: ['capital variable'],
  // Nordic and Baltic
  ab: ['Aktiebolag', 'Aktiebolaget', 'akcinė bendrovė'],
  as: [
    'Aktieselskab',
    'Aktieselskabet',
    'Aksjeselskap',
    'Aktsiaselts',
    'akciová společnost',
    'akciová spoločnosť',
    'anonim şirketi',
  ],
  oy: ['Osakeyhtiö'],
  uab: ['uždaroji akcinė bendrovė'],
  sia: ['sabiedrība ar ierobežotu atbildību'],
  // Central European and Balkan
  zoo: [
    'Sp. z o.o.',
    'z o.o.',
    'Sp. zoo',
    'Spzoo',
    'spółka z o.o.',
    'spółka z ograniczoną odpowiedzialnością',
    'spolka z ograniczona odpowiedzialnoscia',
  ],
  sro: [
    's r.o.',
    'spol. s r.o.',
    'společnost s ručením omezeným',
    'spoločnosť s ručením obmedzeným',
  ],
  doo: ['društvo s ograničenom odgovornošću', 'društvo sa ograničenom odgovornošću'],
  ood: ['оод', 'дружество с ограничена отговорност'],
  eood: ['еоод', 'еднолично дружество с ограничена отговорност'],
  ad: ['akcionarsko društvo', 'акционерно дружество'],
  kft: ['korlátolt felelősségű társaság'],
  rt: ['részvénytársaság'],
  zrt: ['zártkörűen működő részvénytársaság'],
  nyrt: ['nyilvánosan működő részvénytársaság'],
  sti: ['şirketi'],
  // Asian, Gulf, and Hebrew
  kk: ['kabushiki kaisha'],
  sdn: ['sendirian'],
  bhd: ['berhad'],
  pt: ['perseroan terbatas'],
  bsc: ['bahraini shareholding company'],
  fze: ['free zone establishment', 'free zone entity'],
  fzco: ['free zone company'],
  wll: ['with limited liability'],
  בעמ: ['בע"מ'],
};

/** Spellings that hold several forms. A query asks for the first, and any of them reaches the name. */
export const COMPOUND_FORMS: Readonly<Record<string, readonly [string, ...string[]]>> = {
  'private limited company': ['pte', 'ltd', 'co'],
  'private limited co': ['pte', 'ltd', 'co'],
  'private limited': ['pte', 'ltd'],
  'private ltd': ['pte', 'ltd'],
  'proprietary limited': ['pty', 'ltd'],
  'public company limited': ['plc', 'co', 'ltd'],
  'public company ltd': ['plc', 'co', 'ltd'],
  'public co ltd': ['plc', 'co', 'ltd'],
  'public ltd': ['plc', 'ltd'],
};

const COUNTRY_CODES = 'uk usa uae rf';
const SHORT_COUNTRY_CODES = 'hk';
const SHIPS_PREFIXES = 'fv mf ms mt mv my rv ss sy ts пх тк тх';

/** The entries below that say where a party is or what craft it is, not its legal form. */
export const NOT_LEGAL_FORMS: ReadonlySet<string> = new Set(
  [COUNTRY_CODES, SHORT_COUNTRY_CODES, SHIPS_PREFIXES].join(' ').split(' '),
);

/** Forms and country codes with one spelling, and words of a longer form that also stand alone. */
export const PLAIN_FORMS: readonly string[] = [
  'cia pty fzc fz dmcc eirl sasu srls',
  'ysc pjs osoo',
  COUNTRY_CODES,
  'joint stock liability aktsionernoe aktsionernoye otkrytoe zakrytoe obshchestvo общество',
  'ogranichennoi ogranichennoy otvetstvennostyu ограниченнои ответственностью акционерное',
  'sociedad anonima societatea actiuni anonim spolka',
  'аад зат аат таа شذمم ذمم ممح مدمس شمح شمل شمم شمخ شمي',
]
  .join(' ')
  .split(' ');

/**
 * Forms and ships' prefixes so short that they are as likely the name's own:
 * `SC Johnson`, `MS Amlin`, the `Ri` of a person. `name-reading` says when each
 * is which.
 */
export const SHORT_FORMS: readonly string[] = [
  // `eu` and `ua` are the Austrian e.U. and the Dutch U.A.
  'ab ac ad ano as bi ca ci cv ead ek eu ev gup jv kk lda nko ohg ood oy ou pr pt ri rl rt rup sac',
  'saca sal sc sca scs sia spc spr too tov ua uab zat',
  'ад уп',
  SHORT_COUNTRY_CODES,
  SHIPS_PREFIXES,
]
  .join(' ')
  .split(' ');
