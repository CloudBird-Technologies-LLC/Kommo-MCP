// Minimal Kommo API v4 types (only what we use).

export interface KStatus {
  id: number;
  name: string;
  sort: number;
  is_editable: boolean;
  pipeline_id: number;
  color?: string;
  /** 1 = incoming stage (incoming leads / unsorted), 0 = normal */
  type: number;
}

export interface KPipeline {
  id: number;
  name: string;
  sort: number;
  is_main: boolean;
  is_archive: boolean;
  _embedded?: { statuses?: KStatus[] };
}

export interface KEnum {
  id: number;
  value: string;
  sort?: number;
  code?: string | null;
}

export interface KCustomField {
  id: number;
  name: string;
  code: string | null;
  type: string;
  entity_type?: string;
  is_api_only?: boolean;
  enums: KEnum[] | null;
}

export interface KFieldValue {
  value?: unknown;
  enum_id?: number;
  enum_code?: string;
}

export interface KCustomFieldValue {
  field_id: number;
  field_name?: string;
  field_code?: string | null;
  field_type?: string;
  values: KFieldValue[] | null;
}

export interface KTag {
  id: number;
  name: string;
  color?: string | null;
}

export interface KLead {
  id: number;
  name: string;
  price: number | null;
  responsible_user_id: number;
  status_id: number;
  pipeline_id: number;
  loss_reason_id?: number | null;
  created_at: number;
  updated_at: number;
  closed_at?: number | null;
  is_deleted?: boolean;
  custom_fields_values: KCustomFieldValue[] | null;
  _embedded?: {
    tags?: KTag[];
    contacts?: Array<{ id: number; is_main?: boolean }>;
    companies?: Array<{ id: number }>;
  };
}

export interface KContact {
  id: number;
  name: string;
  first_name?: string;
  last_name?: string;
  responsible_user_id: number;
  is_deleted?: boolean;
  custom_fields_values: KCustomFieldValue[] | null;
  _embedded?: { tags?: KTag[]; leads?: Array<{ id: number }> };
}

export interface KUser {
  id: number;
  name: string;
  email: string;
  rights?: { is_active?: boolean; is_admin?: boolean };
}

export interface KBot {
  id: number;
  name: string;
  type_functionality?: string;
  settings?: { active?: boolean };
}

export interface KTemplateButton {
  type: "inline" | "url";
  text: string;
  url?: string;
}

export interface KChatTemplate {
  id: number;
  name: string;
  content: string;
  type?: string;
  is_editable?: boolean;
  buttons?: Array<KTemplateButton | null> | null;
  attachment?: KTemplateAttachment | null;
}

/** Template attachment: id = uuid of the file in the Kommo Drive. */
export interface KTemplateAttachment {
  id: string;
  name: string;
  type: "picture" | "video" | "file" | "document";
}

export interface KEvent {
  id: string;
  type: string;
  entity_id: number;
  entity_type: string;
  created_at: number;
}

/** System stages: won / lost. */
export const STATUS_WON = 142;
export const STATUS_LOST = 143;
