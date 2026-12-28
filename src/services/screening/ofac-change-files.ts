/**
 * @fileoverview Reads one file of OFAC's change archive for the entries it removes.
 * OFAC publishes a change file with every update to its lists, and the lists
 * themselves say nothing of an entry once it is gone, so these files are the only
 * record that one was ever there.
 *
 * What `action="remove"` means turns on the element that carries it:
 *
 * - on `<entity>`, the whole entry left every OFAC list, and the element holds its
 *   full record. Only this is a removal.
 * - on a `<sanctionsList>` of an entity with no action, the entry left that list and
 *   stays on another.
 * - on any other child, one value of a listed entry changed.
 *
 * The file dates a removal. The archive's history gives only the time of upload,
 * which for the earliest files is a year later.
 * @module services/screening/ofac-change-files
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  componentText,
  isoDocumentDate,
  isUsableName,
} from '@/services/screening/ingest-validation.js';
import {
  aliasNameType,
  asText,
  dedupe,
  elementsAt,
  isOfacIdentifierFeature,
  isOfacSourceList,
  mapOfacType,
  recordBody,
} from '@/services/screening/sanctions-ingest.js';
import type {
  IdentifierRecord,
  NameRecord,
  OfacChangeFile,
  OfacRemoval,
} from '@/services/screening/types.js';
import { parseXml } from '@/services/screening/xml.js';
import { requireCompleteDocument, scanRecordFragments } from '@/services/screening/xml-stream.js';

/** A removal before the date of its file is known. */
type UndatedRemoval = Omit<OfacRemoval, 'removalDate'>;

/** The address of a change file in the archive at `archiveUrl`. */
export function changeFileUrl(archiveUrl: string, publicationId: number): string {
  return `${archiveUrl.replace(/\/$/, '')}/${publicationId}`;
}

/**
 * Read a change file's decoded text to its end.
 *
 * @throws ServiceUnavailable when the text ends before its root element closes, or
 *   is not a change file: it carries no publication date, or no entity, of which
 *   OFAC's schema requires at least one. Nothing read up to there is returned.
 */
export async function readChangeFile(
  textChunks: AsyncIterable<string>,
  publicationId: number,
): Promise<OfacChangeFile> {
  const label = `OFAC change file ${publicationId}`;
  const undated: UndatedRemoval[] = [];
  let publishedDate: string | undefined;
  let entities = 0;
  let rejected = 0;
  let removedFromOneList = 0;

  const text = requireCompleteDocument(textChunks, label);
  for await (const { name, xml } of scanRecordFragments(text, ['publicationInfo', 'entity'])) {
    const body = recordBody(parseXml(xml), name);
    if (name === 'publicationInfo') {
      publishedDate = dayOf(asText(body.datePublished));
      continue;
    }
    entities += 1;
    if (attribute(body, 'action') === 'remove') {
      const removed = readRemovedEntity(body);
      if (removed.length === 0) rejected += 1;
      undated.push(...removed);
    } else if (
      elementsAt(body, 'sanctionsLists', 'sanctionsList').some(
        (list) => attribute(list, 'action') === 'remove',
      )
    ) {
      removedFromOneList += 1;
    }
  }

  if (!publishedDate) {
    throw serviceUnavailable(`${label} carries no publication date.`, { publicationId });
  }
  if (entities === 0) throw serviceUnavailable(`${label} holds no entity.`, { publicationId });
  const removalDate = publishedDate;
  return {
    publicationId,
    publishedDate,
    rejected,
    removals: undated.map((removal) => ({ ...removal, removalDate })),
    removedFromOneList,
  };
}

/**
 * A removed entity as one record for each OFAC feed that listed it, or none when it
 * carries no ID, no usable name, or no list.
 */
function readRemovedEntity(entity: Record<string, unknown>): UndatedRemoval[] {
  const sourceEntryId = attribute(entity, 'id');
  const names = readNames(entity);
  const primary = names.find((name) => name.main) ?? names[0];
  if (!sourceEntryId || !primary) return [];

  const lists = heldElements(entity, 'sanctionsLists', 'sanctionsList').flatMap((list) => {
    const label = heldText(list);
    // An edited list date keeps the one it replaced beside it.
    const date = dayOf(attribute(list, 'oldDatePublished') ?? attribute(list, 'datePublished'));
    return label ? [{ label, date }] : [];
  });
  const program = heldElements(entity, 'sanctionsPrograms', 'sanctionsProgram')
    .flatMap((element) => heldText(element) ?? [])
    .join(', ');
  const [type] = elementsAt(entity, 'generalInfo', 'entityType');
  const record = {
    sourceEntryId,
    entityType: mapOfacType(heldText(type)?.toLowerCase()),
    primaryName: primary.name,
    aliases: names
      .filter((name) => name !== primary)
      .map(({ name, nameType }) => ({ name, nameType })),
    identifiers: readIdentifiers(entity),
    ...(program ? { program } : {}),
  };

  return (['ofac_sdn', 'ofac_consolidated'] as const).flatMap((source) => {
    const own = lists.filter((list) => isOfacSourceList(source, list.label));
    if (own.length === 0) return [];
    const [designationDate] = own.flatMap((list) => list.date ?? []).sort();
    return [
      {
        ...record,
        id: `${source}:${sourceEntryId}`,
        source,
        ...(designationDate ? { designationDate } : {}),
      },
    ];
  });
}

/** Every usable name of an entity in document order, `main` marking the primary spelling of its primary name. */
function readNames(entity: Record<string, unknown>): (NameRecord & { main: boolean })[] {
  return heldElements(entity, 'names', 'name').flatMap((element) => {
    const primary = heldValue(element, 'isPrimary') === 'true';
    const nameType = primary
      ? 'primary'
      : aliasNameType(
          heldValue(element, 'aliasType'),
          heldValue(element, 'isLowQuality') === 'true',
        );
    return heldElements(element, 'translations', 'translation').flatMap((translation) => {
      const name = heldValue(translation, 'formattedFullName');
      if (!isUsableName(name)) return [];
      const main = primary && heldValue(translation, 'isPrimary') === 'true';
      return [{ name, nameType, main }];
    });
  });
}

/** An entity's identity documents, then the features that identify it, each in document order. */
function readIdentifiers(entity: Record<string, unknown>): IdentifierRecord[] {
  const documents = heldElements(entity, 'identityDocuments', 'identityDocument').flatMap(
    (element) => {
      const type = heldValue(element, 'type');
      const value = componentText(heldValue(element, 'documentNumber'));
      if (!type || !value) return [];
      const country = componentText(heldValue(element, 'issuingCountry'));
      return [
        {
          type,
          value,
          ...(country ? { country } : {}),
          ...(heldValue(element, 'isValid') === 'false' ? { validity: 'Not valid' } : {}),
        },
      ];
    },
  );
  const features = heldElements(entity, 'features', 'feature').flatMap((element) => {
    const type = heldValue(element, 'type');
    const value = componentText(heldValue(element, 'value'));
    return type && value && isOfacIdentifierFeature(type) ? [{ type, value }] : [];
  });
  return dedupe([...documents, ...features]);
}

/** An attribute of a parsed element, trimmed; undefined when the element carries none of that name. */
function attribute(element: unknown, name: string): string | undefined {
  return typeof element === 'object' && element !== null
    ? asText((element as Record<string, unknown>)[`@_${name}`])
    : undefined;
}

/** The elements at `path` that the entry had before this file, leaving out any the file itself adds. */
function heldElements(node: unknown, ...path: string[]): unknown[] {
  return elementsAt(node, ...path).filter((element) => attribute(element, 'action') !== 'add');
}

/**
 * An element's text as the entry held it before this file. OFAC can edit a value of
 * an entry in the file that removes it, with the text it replaced in `oldValue`.
 */
function heldText(element: unknown): string | undefined {
  switch (attribute(element, 'action')) {
    case 'add':
      return;
    case 'update':
      return attribute(element, 'oldValue');
    default:
      return asText(element);
  }
}

/** {@link heldText} of an element's child. */
function heldValue(element: unknown, child: string): string | undefined {
  return heldText(elementsAt(element, child)[0]);
}

/** The day of an XML date or date and time, `YYYY-MM-DD`, as written: its offset is never applied. */
function dayOf(text: string | undefined): string | undefined {
  const day = isoDocumentDate(text?.slice(0, 10));
  return day?.length === 10 ? day : undefined;
}
