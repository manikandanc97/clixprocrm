import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import * as path from 'path';
import { getErrorMessage } from '../types/error.types';

export interface UploadAttachmentResult {
  storageUrl: string;
  storagePath: string;
  fileName: string;
  fileSize: number;
  fileType: string;
}

export interface UploadPrivateDocumentResult {
  storagePath: string;
  fileName: string;
  fileSize: number;
  fileType: string;
}

const ATTACHMENTS_BUCKET = 'crm-attachments';
const PRIVATE_DOCUMENTS_BUCKET = 'crm-private-documents';
const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024; // 25MB

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private supabaseClient: SupabaseClient | null = null;
  private bucketChecked = false;
  private privateBucketChecked = false;

  private getSupabase(): SupabaseClient {
    if (this.supabaseClient) return this.supabaseClient;

    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
      throw new BadRequestException(
        'Supabase storage configuration is missing',
      );
    }

    this.supabaseClient = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    return this.supabaseClient;
  }

  public async ensureAttachmentsBucketExists(): Promise<void> {
    if (this.bucketChecked) return;

    try {
      const supabase = this.getSupabase();
      const { data: buckets, error } = await supabase.storage.listBuckets();
      if (!error && buckets) {
        const exists = buckets.some((b) => b.name === ATTACHMENTS_BUCKET);
        if (!exists) {
          await supabase.storage.createBucket(ATTACHMENTS_BUCKET, {
            public: true,
            fileSizeLimit: '25MB',
          });
          this.logger.log(
            `Created Supabase storage bucket: ${ATTACHMENTS_BUCKET}`,
          );
        }
      }
      this.bucketChecked = true;
    } catch (err: unknown) {
      this.logger.warn(
        `Storage attachments bucket initialization notice: ${getErrorMessage(err)}`,
      );
      this.bucketChecked = true;
    }
  }

  /**
   * Upload an attachment file buffer directly into Supabase Storage.
   */
  async uploadAttachment(
    tenantId: string,
    entityFolder: string,
    fileBuffer: Buffer,
    originalFilename: string,
    mimeType?: string,
  ): Promise<UploadAttachmentResult> {
    if (!tenantId) {
      throw new BadRequestException('Tenant ID is required for storage upload');
    }

    if (!fileBuffer || fileBuffer.length === 0) {
      throw new BadRequestException('Attachment file buffer is empty');
    }

    if (fileBuffer.length > MAX_ATTACHMENT_SIZE_BYTES) {
      throw new BadRequestException('File size exceeds the 25MB maximum limit');
    }

    await this.ensureAttachmentsBucketExists();

    const sanitizedBaseName = path
      .basename(originalFilename || 'attachment')
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    const timestamp = Date.now();
    const storagePath = `${tenantId}/${entityFolder}/${timestamp}_${sanitizedBaseName}`;
    const resolvedMime = mimeType || 'application/octet-stream';

    const supabase = this.getSupabase();
    const { error: uploadError } = await supabase.storage
      .from(ATTACHMENTS_BUCKET)
      .upload(storagePath, fileBuffer, {
        contentType: resolvedMime,
        upsert: true,
      });

    if (uploadError) {
      this.logger.error(
        `Supabase attachment upload error: ${uploadError.message}`,
      );
      throw new BadRequestException(
        `Failed to store attachment in Supabase Storage: ${uploadError.message}`,
      );
    }

    const { data: publicUrlData } = supabase.storage
      .from(ATTACHMENTS_BUCKET)
      .getPublicUrl(storagePath);

    const storageUrl = publicUrlData?.publicUrl || '';

    return {
      storageUrl,
      storagePath: `${ATTACHMENTS_BUCKET}/${storagePath}`,
      fileName: sanitizedBaseName,
      fileSize: fileBuffer.length,
      fileType: resolvedMime,
    };
  }

  /**
   * Delete an attachment from Supabase Storage by its bucket path.
   */
  async deleteAttachment(storagePath: string): Promise<void> {
    if (!storagePath) return;

    try {
      const cleanPath = storagePath.startsWith(`${ATTACHMENTS_BUCKET}/`)
        ? storagePath.replace(`${ATTACHMENTS_BUCKET}/`, '')
        : storagePath;

      const supabase = this.getSupabase();
      await supabase.storage.from(ATTACHMENTS_BUCKET).remove([cleanPath]);
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to delete storage file ${storagePath}: ${getErrorMessage(err)}`,
      );
    }
  }

  private async ensurePrivateDocumentsBucketExists(): Promise<void> {
    if (this.privateBucketChecked) return;

    try {
      const supabase = this.getSupabase();
      const { data: buckets, error } = await supabase.storage.listBuckets();
      if (!error && buckets) {
        const exists = buckets.some((b) => b.name === PRIVATE_DOCUMENTS_BUCKET);
        if (!exists) {
          await supabase.storage.createBucket(PRIVATE_DOCUMENTS_BUCKET, {
            public: false,
            fileSizeLimit: '25MB',
          });
          this.logger.log(
            `Created private Supabase storage bucket: ${PRIVATE_DOCUMENTS_BUCKET}`,
          );
        }
      }
      this.privateBucketChecked = true;
    } catch (err: unknown) {
      this.logger.warn(
        `Private documents bucket initialization notice: ${getErrorMessage(err)}`,
      );
      this.privateBucketChecked = true;
    }
  }

  /**
   * Validates that a private document key strictly belongs to the given tenant
   * (and optional entity subfolder) with no path traversal.
   */
  validatePrivateDocumentPath(
    tenantId: string,
    storagePath: string,
    expectedSubfolder?: string,
  ): string {
    if (!tenantId || !storagePath || typeof storagePath !== 'string') {
      throw new ForbiddenException(
        'Access denied: invalid or cross-tenant document path',
      );
    }

    const normalized = storagePath.replace(/^\/+/, '');
    if (
      normalized.includes('..') ||
      normalized.includes('\\') ||
      normalized.includes('\0')
    ) {
      throw new ForbiddenException(
        'Access denied: invalid or cross-tenant document path',
      );
    }

    const expectedPrefix = expectedSubfolder
      ? `tenants/${tenantId}/${expectedSubfolder.replace(/^\/+|\/+$/g, '')}/`
      : `tenants/${tenantId}/`;

    if (!normalized.startsWith(expectedPrefix)) {
      throw new ForbiddenException(
        'Access denied: invalid or cross-tenant document path',
      );
    }

    return normalized;
  }

  /**
   * Uploads a sensitive document (e.g. quotation PDF) into the private bucket.
   * Never exposes or generates a public URL.
   */
  async uploadPrivateDocument(
    tenantId: string,
    entityFolder: string,
    fileBuffer: Buffer,
    originalFilename: string,
    mimeType = 'application/pdf',
  ): Promise<UploadPrivateDocumentResult> {
    if (!tenantId) {
      throw new BadRequestException('Tenant ID is required for storage upload');
    }

    if (!fileBuffer || fileBuffer.length === 0) {
      throw new BadRequestException('Document file buffer is empty');
    }

    if (fileBuffer.length > MAX_ATTACHMENT_SIZE_BYTES) {
      throw new BadRequestException('File size exceeds the 25MB maximum limit');
    }

    const cleanFolder = (entityFolder || 'documents')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.\./g, '');
    const sanitizedBaseName = path
      .basename(originalFilename || 'document.pdf')
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `tenants/${tenantId}/${cleanFolder}/${Date.now()}_${sanitizedBaseName}`;
    this.validatePrivateDocumentPath(tenantId, storagePath);

    await this.ensurePrivateDocumentsBucketExists();

    const supabase = this.getSupabase();
    const { error: uploadError } = await supabase.storage
      .from(PRIVATE_DOCUMENTS_BUCKET)
      .upload(storagePath, fileBuffer, {
        contentType: mimeType,
        upsert: false,
      });

    if (uploadError) {
      this.logger.error(
        `Private document upload error: ${uploadError.message}`,
      );
      throw new BadRequestException(
        `Failed to store private document: ${uploadError.message}`,
      );
    }

    return {
      storagePath,
      fileName: sanitizedBaseName,
      fileSize: fileBuffer.length,
      fileType: mimeType,
    };
  }

  /**
   * Generates a short-lived signed URL for an authorized private document.
   */
  async createPrivateDocumentSignedUrl(
    tenantId: string,
    storagePath: string,
    expiresInSeconds = 300,
    expectedSubfolder?: string,
  ): Promise<string> {
    const cleanPath = this.validatePrivateDocumentPath(
      tenantId,
      storagePath,
      expectedSubfolder,
    );

    const supabase = this.getSupabase();
    const { data, error } = await supabase.storage
      .from(PRIVATE_DOCUMENTS_BUCKET)
      .createSignedUrl(cleanPath, expiresInSeconds);

    if (error || !data?.signedUrl) {
      throw new BadRequestException(
        `Failed to generate signed document URL: ${error?.message || 'Unknown error'}`,
      );
    }

    return data.signedUrl;
  }

  /**
   * Downloads a private document buffer for authorized API streaming.
   */
  async downloadPrivateDocument(
    tenantId: string,
    storagePath: string,
    expectedSubfolder?: string,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const cleanPath = this.validatePrivateDocumentPath(
      tenantId,
      storagePath,
      expectedSubfolder,
    );

    const supabase = this.getSupabase();
    const { data, error } = await supabase.storage
      .from(PRIVATE_DOCUMENTS_BUCKET)
      .download(cleanPath);

    if (error || !data) {
      throw new BadRequestException(
        `Failed to download private document: ${error?.message || 'Not found'}`,
      );
    }

    const arrayBuffer = await data.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      fileName: path.basename(cleanPath),
    };
  }

  /**
   * Deletes a private document after verifying tenant-scoped ownership path.
   */
  async deletePrivateDocument(
    tenantId: string,
    storagePath: string,
    expectedSubfolder?: string,
  ): Promise<void> {
    const cleanPath = this.validatePrivateDocumentPath(
      tenantId,
      storagePath,
      expectedSubfolder,
    );

    const supabase = this.getSupabase();
    await supabase.storage.from(PRIVATE_DOCUMENTS_BUCKET).remove([cleanPath]);
  }
}
