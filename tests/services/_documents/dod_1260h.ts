/**
 * @fileoverview The section 1260H notices in the smallest form their reader accepts:
 * a search that finds one annual list, and that list. Also what a test needs to lay
 * out any other set of notices.
 * @module tests/services/_documents/dod_1260h
 */

import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';

/** A notice as the Federal Register search describes it. */
export interface NoticeHead {
  action: string | null;
  document_number: string;
  full_text_xml_url: string | null;
  publication_date: string;
  title: string;
}

/** A notice's description, its full text where the Federal Register keeps it. */
export function noticeHead(
  number: string,
  date: string,
  title: string,
  action: string | null,
): NoticeHead {
  return {
    action,
    document_number: number,
    full_text_xml_url: `https://www.federalregister.gov/documents/full_text/xml/${date.replaceAll('-', '/')}/${number}.xml`,
    publication_date: date,
    title,
  };
}

export const ANNUAL = [
  'Notice of Availability of Designation of Chinese Military Companies',
  'Notice of Chinese military companies operating in the United States.',
] as const;

/** The search's answer, on one page. */
export const searchAnswer = (heads: readonly NoticeHead[], count = heads.length): string =>
  JSON.stringify({ count, total_pages: 1, results: heads });

/** A notice's full text around `paragraphs`, what its supplementary information holds before the signature. */
export const noticeXml = (number: string, paragraphs: string): string => `<NOTICE>
    <PREAMB>
        <AGENCY TYPE="S">DEPARTMENT OF DEFENSE</AGENCY>
        <SUM><HD SOURCE="HED">SUMMARY:</HD><P>The Deputy Secretary of Defense has determined that the entities listed in the <E T="02">SUPPLEMENTARY INFORMATION</E> section satisfy the requirements.</P></SUM>
    </PREAMB>
    <SUPLINF>
        <HD SOURCE="HED">SUPPLEMENTARY INFORMATION:</HD>
        <P>
            Section 1260H requires the Secretary of Defense to publish the unclassified portion of the list in the
            <E T="04">Federal Register</E>
            .
        </P>
        ${paragraphs}
        <SIG>
            <DATED>Dated: June 5, 2026.</DATED>
            <NAME>Aaron T. Siegel,</NAME>
        </SIG>
    </SUPLINF>
    <FRDOC>[FR Doc. ${number} Filed 6-8-26; 12:30 pm]</FRDOC>
    <BILCOD>BILLING CODE 6001-FR-P</BILCOD>
</NOTICE>
`;

const head = noticeHead('2026-11571', '2026-06-10', ...ANNUAL);

export const responses: ReadonlyMap<string, string> = new Map([
  [DEFAULT_SOURCE_URLS.dod1260h, searchAnswer([head])],
  [
    head.full_text_xml_url as string,
    noticeXml(
      head.document_number,
      `<P>The Deputy Secretary of Defense has determined that the following entities qualify for designation as “Chinese military companies”:</P>
        <FP SOURCE="FP-1">Contemporary Amperex Technology Co., Ltd. (CATL)</FP>
        <P>• CATL is indirectly affiliated with MIIT.</P>`,
    ),
  ],
]);

export const entryId = 'contemporary-amperex-technology-co-ltd';
