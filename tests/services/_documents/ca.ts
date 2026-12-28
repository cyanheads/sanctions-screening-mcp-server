/**
 * @fileoverview The Canadian list as the publisher lays it out, in the smallest file
 * its reader accepts: every column holds a value in at least one record.
 * @module tests/services/_documents/ca
 */

import { DEFAULT_SOURCE_URLS } from '@/config/server-config.js';

/** The file's element for each column, in the order a record holds them. */
export const CA_ELEMENTS = {
  Country: 'Country-Pays',
  EntityOrShip: 'EntityOrShip-EntiteOuNavire',
  TitleOrShipType: 'TitleOrShipType-TitreOuTypeDeNavire',
  LastName: 'LastName-NomDeFamille',
  GivenName: 'GivenName-Prenom',
  Aliases: 'Aliases-Alias',
  ShipIMONumber: 'ShipIMONumber-NumeroOMIDuNavire',
  DateOfBirthOrShipBuildDate:
    'DateOfBirthOrShipBuildDate-DateDeNaissanceOuDateDeConstructionDuNavire',
  Schedule: 'Schedule-Annexe',
  Item: 'Item-NumeroDarticle',
  DateOfListing: 'DateOfListing-DateDinscription',
} as const;

/** A record's cells as the file writes them; one left out has no element. */
export type CaRecord = Partial<Record<keyof typeof CA_ELEMENTS, string>>;

/** A whole file of `records`. */
export function caDocument(records: readonly CaRecord[]): string {
  const cells = (record: CaRecord) =>
    Object.entries(CA_ELEMENTS)
      .flatMap(([column, element]) => {
        const text = record[column as keyof CaRecord];
        return text === undefined ? [] : [`\t\t<${element}>${text}</${element}>\n`];
      })
      .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<data-set xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${records.map((record) => `\t<record>\n${cells(record)}\t</record>\n`).join('')}</data-set>`;
}

/** A person, listed with a title. */
export const CA_PERSON: CaRecord = {
  Country: 'Russia / Russie',
  TitleOrShipType: 'Major General | major-général',
  LastName: 'ANISIMOV',
  GivenName: 'Nikita Yurievich\u00a0',
  Aliases: 'ANISIMOV, Nikita Yuryevich; Никита Юрьевич Анисимов',
  DateOfBirthOrShipBuildDate: '1978-02-20',
  Schedule: '1, Part 1 ',
  Item: '1592',
  DateOfListing: '2026-05-08',
};

/** A ship, the one kind of entry that fills all three ship columns. */
export const CA_SHIP: CaRecord = {
  Country: 'Russia / Russie',
  EntityOrShip: 'Otla',
  TitleOrShipType: 'Oil Tanker | Navire-citerne pour\nproduits pétroliers',
  ShipIMONumber: ' 9299719 ',
  DateOfBirthOrShipBuildDate: '2005',
  Schedule: '1.1',
  Item: '384',
  DateOfListing: '2025-11-06',
};

/** Every address the reader requests under the default settings, and what it answers. */
export const responses: ReadonlyMap<string, string> = new Map([
  [DEFAULT_SOURCE_URLS.caSanctions, caDocument([CA_PERSON, CA_SHIP])],
]);

/** An entry {@link responses} yields. */
export const entryId = 'russia-1.1-384';
