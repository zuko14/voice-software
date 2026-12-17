import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { UploadRequest, UploadTicket } from '../../contracts/api.ts';
import { AppError } from '../../lib/errors.ts';
import { route } from '../route.ts';

// What each purpose accepts. The browser's own idea of a type is only a first filter: documents.ts and the lead import read the first bytes of the file.
// shortcut: the lead-upload list is a first guess (CSV, Excel, phone photos); P3-02 and P3-06 adjust it when they read these files.
const TYPES = {
  knowledge: { 'application/pdf': 'pdf' },
  'lead-uploads': { 'text/csv': 'csv', 'application/vnd.ms-excel': 'csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' },
} as const satisfies Record<string, Record<string, string>>;
const SAY = { knowledge: 'Only PDF files can be added to the Business Brain. For anything else, paste the text.',
  'lead-uploads': 'Lead lists must be a CSV or Excel file, or a photo (JPG, PNG, WebP or HEIC).' };

export function uploadRoutes(app: FastifyInstance): void {
  // slow: signing talks to storage, so no transaction stays open meanwhile
  route(app, { method: 'POST', url: '/api/v1/uploads', auth: 'supervisor', body: UploadRequest, reply: UploadTicket, slow: true, handler: async (c) => {
    const { purpose, files } = c.body;
    if (purpose === 'knowledge' && c.role !== 'admin') throw new AppError('forbidden', 'Only an admin can add to the Business Brain');
    const types: Record<string, string> = TYPES[purpose];
    const exts = files.map((f) => {
      if (f.size < 1) throw new AppError('validation_failed', 'That file is empty');
      const ext = types[f.mime];
      if (!ext) throw new AppError('unsupported_file', SAY[purpose]);
      return ext;
    });
    // The path never uses the file's name: a name cannot climb out of the client's folder or overwrite another upload.
    const uploads = await Promise.all(exts.map(async (ext) => {
      const path = `${c.tenantId}/${randomUUID()}.${ext}`;
      const { url, expiresAt } = await c.deps.storage.signUpload(purpose, path);
      return { path, signed_url: url, expires_at: expiresAt.toISOString() };
    }));
    return { uploads };
  } });
}
