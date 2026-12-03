import type { ExportConfig, ImageEntry, InspectionRecord } from '../types';

/**
 * Picks the images of one record that an export wants. Filters on the record's
 * result and defect type, and on each image's kind. An omitted filter means
 * "no filter". Workspaces, sessions and dates are filtered earlier, in the
 * database query, so they are not checked here.
 */
export function selectImages(record: InspectionRecord, select: ExportConfig['select']): ImageEntry[] {
  if (select.results && !select.results.includes(record.result)) return [];
  if (select.defectTypes && (record.defectType === null || !select.defectTypes.includes(record.defectType))) {
    return [];
  }
  const kinds = select.imageKinds;
  return kinds ? record.images.filter((image) => kinds.includes(image.kind)) : [...record.images];
}
