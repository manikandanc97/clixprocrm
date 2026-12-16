import { IsArray, IsEnum } from 'class-validator';
import type { LeadImportRow } from '../services/leads.import.service';

export class BulkImportDto {
  @IsEnum(['skip', 'update', 'create'])
  duplicateStrategy: 'skip' | 'update' | 'create' = 'skip';

  @IsArray()
  leads: LeadImportRow[];
}
