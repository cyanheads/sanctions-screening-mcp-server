/**
 * @fileoverview The consolidated text of Regulation 833/2014 in the Publications
 * Office's own markup, in the smallest form its reader accepts: one entry in each of
 * the five annexes that must have a table. The builders are the markup's forms, so a
 * test can lay out any other annex the way the text does.
 * @module tests/services/_documents/eu_833
 */

const PUBLICATIONS_OFFICE = 'https://publications.europa.eu';

/** The lookup of the text's versions, as it is sent. */
export const VERSIONS_URL = `${PUBLICATIONS_OFFICE}/webapi/rdf/sparql?query=${encodeURIComponent('PREFIX cdm: <http://publications.europa.eu/ontology/cdm#> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> SELECT DISTINCT ?celex ?text WHERE { ?act cdm:resource_legal_id_celex "32014R0833"^^xsd:string . ?version cdm:act_consolidated_consolidates_resource_legal ?act ; cdm:resource_legal_id_celex ?celex . ?expression cdm:expression_belongs_to_work ?version ; cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> . ?manifestation cdm:manifestation_manifests_expression ?expression ; cdm:manifestation_type "xhtml"^^xsd:string . ?text cdm:item_belongs_to_manifestation ?manifestation }')}`;

/** Where the lookup says one version is: an `http://` address. */
export const TEXT_PATH = '/resource/cellar/cc78bc74-2421-11ef-a195-01aa75ed71a1.0001.03/DOC_2';
export const TEXT_URL = `${PUBLICATIONS_OFFICE}${TEXT_PATH}`;

/** The lookup's answer: each version's CELEX number and the path of its text. */
export function versionsAnswer(versions: Readonly<Record<string, string>>): string {
  const cell = (type: string, value: string) => ({ type, value });
  return JSON.stringify({
    head: { link: [], vars: ['celex', 'text'] },
    results: {
      distinct: false,
      ordered: true,
      bindings: Object.entries(versions).map(([celex, path]) => ({
        celex: cell('literal', celex),
        text: cell('uri', `http://publications.europa.eu${path}`),
      })),
    },
  });
}

/** An amendment mark on a line of its own, and the dashes that follow one for a deletion. */
export const amended = (mark: string, rest = '') =>
  `<p class="modref"><a href="http://publications.europa.eu/resource/celex/32026R1848" title="32026R1848: INSERTED">▼${mark}</a>${rest}</p>`;

/** A passage that a corrigendum changed, marked at both ends inside its line. */
export const corrected = (text: string) =>
  `<span><a href="http://publications.europa.eu/resource/celex/32026R0506R%2801%29" title="32026R0506R(01): REPLACED"><span class="boldface">►C15</span></a></span> ${text}<span class="boldface"> ◄ </span>`;

/** A line of a table's cell or of an annex. */
export const line = (text: string) => `<p class="tbl-norm">${text}</p>`;

/** A table's cell: its one line, or its lines. */
export type Cell = readonly string[] | string;

/** A table row. An empty cell is printed as the text prints it. */
export const row = (...cells: Cell[]) =>
  `<tr>${cells
    .map((cell) => {
      const lines = typeof cell === 'string' ? [cell] : cell;
      const body = lines.some(Boolean) ? lines.map(line).join('') : '<p class="normal"> </p><div/>';
      return `<td valign="top">\n${body}</td>`;
    })
    .join('')}</tr>`;

/** A row merged across `span` columns that holds an amendment mark. */
export const amendedRow = (span: number, mark: string, rest = '') =>
  `<tr><td colspan="${span}">${amended(mark, rest)}</td></tr>`;

export const table = (...rows: readonly string[]) =>
  `<p><br/></p><div class="centered"><table width="240" border="1"><col width="50%"/><tbody>${rows.join('\n')}</tbody></table></div>`;

/** An annex: its title, the line that says what it lists, and what follows. */
export const annex = (number: string, heading: string, ...body: readonly string[]) =>
  `<div><p><br/></p><hr class="separator-annex"/><p class="title-annex-1" id="id-${number}">ANNEX ${number}</p><p class="title-annex-2">${heading}</p>${body.join('\n')}</div>`;

export const LEGAL_PERSONS = 'List of legal persons, entities and bodies referred to in';
export const MILITARY_COLUMNS = row('Number', 'Name', 'Identifying Information', 'Date of listing');
export const VESSEL_COLUMNS = row(
  '',
  'Vessel name',
  'IMO number',
  'Grounds for inclusion',
  'Date of application',
);

/** The five annexes that a text must have, each with one entry. */
export const REQUIRED_ANNEXES = {
  IV: annex(
    'IV',
    'This Annex lists natural or legal persons, entities or bodies which are military end-users.',
    '<p class="title-gr-seq-level-1"><span class="norm">List of natural or legal persons, entities or bodies, referred to in Articles 2(7), 2a(7) and 2b(1)</span></p>',
    table(
      MILITARY_COLUMNS,
      row(
        '1.',
        [
          'JSC Sirius',
          'Local name: Открытое Акционерное Общество «Концерн «Сириус» (ОАО «Концерн «Сириус»)',
          'A.k.a: JSC Concern Sirius; Kontsern Sirius',
        ],
        [
          'Address(es): 119435, Moscow, Pirogovskaya M. Str., 18, Building 1, Russian Federation',
          'Telephone: + 7 (495) 926-78-9; + 7 (495) 772-42-82; + 7 (926) 998-67-10',
          'Website: www.con-sirius.ru; http://rostec.ru/about/company/341',
          'Registration number: 7704730655 (Tax ID/INN)',
        ],
        '12.9.2014',
      ),
    ),
  ),
  XIV: annex(
    'XIV',
    'List of legal persons, entities and bodies referred to in article 5h',
    table(
      row('Name of the legal person, entity or body', 'Date of application'),
      row('Bank Otkritie', '12 March 2022'),
    ),
  ),
  XLII: annex(
    'XLII',
    'List of vessels referred to in Article 3s',
    table(
      VESSEL_COLUMNS,
      row(
        '1.',
        'Angara',
        '9179842',
        ['Article 3s(2), point (a):', 'transport goods and technology used in the defence sector'],
        '25.6.2024',
      ),
    ),
  ),
  XLIV: annex(
    'XLIV',
    `${LEGAL_PERSONS} Article 5ac`,
    table(
      row('', 'Name of the legal person, entity or body', 'Entry into force'),
      row('1.', 'Bank BelVEB', '25 February 2025'),
    ),
  ),
  XLV: annex(
    'XLV',
    `${LEGAL_PERSONS} Article 5ad`,
    '<p class="norm">Part A – list of credit and financial institutions established outside of the Union</p>',
    table(
      row('Name of the legal person, entity or body', 'Entry into force'),
      row('Payeer', '25 November 2025'),
    ),
  ),
} as const;

/**
 * The table of Article 5bc's countries, which a text can print at the end of Annex LV.
 * Its first title is the heading of {@link COUNTRY_ANNEX}, but for a no-break space.
 */
export const COUNTRY_TABLE = table(
  row('List of countries referred to in Article\u{a0}5bc', 'Date of application'),
  row('Kyrgyzstan', '7.1.2027'),
);

/** Annex LVII, which lists countries: its heading, and `body` when the table stands where it belongs. */
export const countryAnnex = (body = '<p class="norm"/>') =>
  annex('LVII', 'List of countries referred to in Article 5bc', body);

export const REFERENCE_LINE = '02014R0833 — EN — 25.06.2024 — 021.001';

/** A whole text: its reference line, an article, and its annexes. */
export function euText(
  annexes: readonly string[] = Object.values(REQUIRED_ANNEXES),
  reference = REFERENCE_LINE,
): string {
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML//EN" "xhtml-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Consolidated TEXT: 32014R0833 — EN — 25.06.2024</title></head>
<body>
<p class="reference">${reference}</p>
<p class="disclaimer">This text is meant purely as a documentation tool and has no legal effect.</p>
<p class="title-article-norm">Article 5h</p>
${amended('M7')}<p class="norm">It shall be prohibited to engage in any transaction with legal persons listed in Annex XIV.</p>
${annexes.join('\n')}
</body>
</html>
`;
}

/** Every address the reader requests under the default settings, and what it answers. */
export const responses: ReadonlyMap<string, string> = new Map([
  [VERSIONS_URL, versionsAnswer({ '02014R0833-20240625': TEXT_PATH })],
  [TEXT_URL, euText()],
]);

/** An entry {@link responses} yields. */
export const entryId = 'annex-xlii-1';
