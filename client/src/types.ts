export type Workspace='local'|'demo';
export interface Entity {id:string;revision:number;created_at?:string;updated_at?:string}
export interface Material extends Entity {image_url?:string;image_source?:string;image_kind?:'product'|'illustrative'|'none';tags?:string[];name:string;category:string;sku:string;manufacturer_id:string|null;spec:string;unit:string;pack_size:string|null;pack_unit:string;coverage_rate:string|null;coverage_basis:string|null;coat_count:number|null;color:string;notes:string;evidence:unknown}
export interface Supplier extends Entity{name:string;roles:string[];region:string;contact:string;notes:string}
export interface Source extends Entity{name:string;url:string;kind:string;rights:string;check_interval_days:number;last_checked_at:string|null;notes:string;[key:string]:unknown}
export interface Quote extends Entity{material_id:string;material_revision?:number|null;supplier_id:string;source_id:string|null;document_id:string|null;locator:string;unit_price:string;price_unit:string;price_kind:string;quoted_on:string;valid_until:string|null;currency:string;region:string;moq:string;tiers:{min_quantity:string;unit_price:string}[];tax_mode:string;tax_rate:string|null;freight:string|null;scope:string;status:string;review_note:string}
export interface Line{id:string;room:string;name:string;surface_type:string;material_id:string|null;material_revision?:number|null;quote_id:string|null;quote_revision:number|null;quantity:string|null;unit:string;waste_rate:string;merge_group:string;batch:string;delivery_batch:string;purchase_override:string|null;drawing_id:string|null;drawing_revision?:number|null;region_id:string|null;notes:string}
export interface Project extends Entity{name:string;region:string;budget:string|null;as_of:string;estimate_mode:string;cost_boundary:string;lines:Line[]}
export interface Document extends Entity{filename:string;kind:string;text?:string;[key:string]:unknown}
export interface Region{id:string;name:string;points:[number,number][];area:string|null;confirmed:boolean;page?:number}
export interface Drawing extends Entity{project_id:string;document_id:string;filename:string;format:string;pages:{page:number;width:number;height:number}[];unit:string;scale_factor:string|null;scale_confirmed:boolean;regions:Region[];warnings:string[];[key:string]:unknown}
export interface Estimate{known_subtotal:string;total:string|null;status:string;missing:unknown[];warnings:unknown[];groups:Record<string,unknown>[];[key:string]:unknown}
export interface State{materials:Material[];suppliers:Supplier[];sources:Source[];quotes:Quote[];projects:Project[];documents:Document[];drawings:Drawing[];audit:unknown[];capabilities:Record<string,unknown>}
export type Collection='materials'|'suppliers'|'sources'|'quotes'|'projects';
export type Page='workbench'|'materials'|'sources'|'projects'|'compare';
export interface Context{state:State;workspace:Workspace;run:<T>(action:()=>Promise<T>)=>Promise<T|undefined>;reload:()=>Promise<void>;navigate:(page:Page)=>void;edit:(collection:Collection,entity?:Entity)=>void;importData:()=>void}
