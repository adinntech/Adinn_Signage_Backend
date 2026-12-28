export const ROLES = [
  'SUPER_ADMIN',
  'BD',
  'CLIENT_SERVICING',
  'RECCE_COORDINATOR',
  'RECCE_EXECUTIVE',
  'VENDOR',
  'OPERATIONS',
  'FINANCE',
  'MANAGEMENT',
  // In-house recce amount approval (2026-12-09): Operation Head approves every allocation; CMD approves in-house amounts above the limit.
  'OPERATION_HEAD',
  'CMD',
  // BOM Studio (2026-12-18): fabrication BOM workflow. Separate from the Recce roles; they see no Recce data.
  'BOM_ADMIN',
  'BOM_OPERATIONS',
  'BOM_INVENTORY',
] as const;
export type Role = (typeof ROLES)[number];

// Permission keys are `module:action`. Modules are added per phase.
export const PERMISSIONS = [
  'dashboard:view',
  'users:manage',
  'projects:read',
  'projects:write',
  'clients:read',
  'clients:write',
  'communications:read',
  'communications:write',
  'sites:read',
  'sites:write',
  'assignments:manage',
  'field:execute',
  'verification:manage',
  'vendors:manage',
  'finance:manage',
  'reports:read',
  // BD CRM: sales pipeline (orders), Company Profile email template, master rate card
  'sales:read',
  'sales:write',
  'templates:manage',
  'ratecards:manage',
  // Rate Card Creation (Client Servicing): rate cards without an order, priced from the master rates (read only).
  'ratecards:create',
  // Client-side approval of shop details, measurements and board decisions (BD and Client Servicing).
  'approvals:client',
  // Recce staff add and correct the shops of an ASO project assigned to them, one by one, while they are at each shop.
  'sites:capture',
  // See the projects assigned to you (and their shops) without the commercial side: documents, cost, approvals. Recce staff.
  'jobs:read',
  // Import existing clients from Zoho Books into the client master (SUPER_ADMIN).
  'zoho:sync',
  // Adinn Connect: team channels, project channels and direct messages. Every web role has it; what each person can see is decided per channel.
  'connect:use',
  // Recce cost module: submit own trip claims / review them (Admin edits the rates with finance:manage).
  'recce-cost:submit',
  'recce-cost:review',
  // Admin panel: who each kind of request email goes to (To / CC / BCC / reply mailbox). SUPER_ADMIN only.
  'mail:manage',
  // Review recce photo submissions as Client Servicing (client requirement stage). Recce Operations uses verification:manage.
  'recce:review-cs',
  // Media catalog: add, edit and delete media types, installation types and the site questions (SUPER_ADMIN only; web and phone).
  'catalog:manage',
  // In-house recce amount approval: Admin sets the limit and mode; Operation Head and CMD decide.
  'inhouse:policy',
  'inhouse:approve-head',
  'inhouse:approve-cmd',
  // BOM Studio: Admin (users, overview), Operations (designs the board, submits the BOM), Inventory (issues material, stock, rates).
  'bom:admin',
  'bom:design',
  'bom:inventory',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  SUPER_ADMIN: PERMISSIONS,
  // Client Servicing: the orders BD hands over to them (scoped to their own orders in the sales module) and the clients.
  // Add more permissions here as its modules are built.
  // projects:* and clients:write let Client Servicing use the same Create & Assign Project wizard BD has (new client, project, assignment).
  CLIENT_SERVICING: ['sales:read', 'clients:read', 'ratecards:create', 'clients:write', 'projects:read', 'projects:write', 'connect:use', 'recce:review-cs'],
  BD: ['dashboard:view', 'projects:read', 'projects:write', 'clients:read', 'clients:write', 'communications:read', 'communications:write', 'sites:read', 'sites:write', 'reports:read', 'sales:read', 'sales:write', 'templates:manage', 'ratecards:manage', 'approvals:client', 'connect:use'],
  RECCE_COORDINATOR: [
    'dashboard:view', 'projects:read', 'clients:read', 'communications:read', 'communications:write', 'sites:read', 'sites:write',
    'assignments:manage', 'verification:manage', 'vendors:manage', 'reports:read', 'connect:use', 'recce-cost:submit', 'recce-cost:review',
  ],
  RECCE_EXECUTIVE: ['dashboard:view', 'jobs:read', 'sites:read', 'sites:capture', 'field:execute', 'recce-cost:submit'],
  VENDOR: ['dashboard:view', 'sites:read', 'field:execute'],
  OPERATIONS: ['dashboard:view', 'projects:read', 'clients:read', 'communications:read', 'communications:write', 'sites:read', 'sites:write', 'verification:manage', 'vendors:manage', 'reports:read', 'connect:use', 'recce-cost:submit', 'recce-cost:review'],
  FINANCE: ['dashboard:view', 'projects:read', 'clients:read', 'communications:read', 'finance:manage', 'reports:read', 'connect:use', 'recce-cost:review'],
  MANAGEMENT: ['dashboard:view', 'projects:read', 'clients:read', 'communications:read', 'sites:read', 'reports:read', 'connect:use'],
  // Both see every project (read only) and decide only at their own approval stage.
  OPERATION_HEAD: ['dashboard:view', 'projects:read', 'clients:read', 'sites:read', 'reports:read', 'connect:use', 'inhouse:approve-head'],
  CMD: ['dashboard:view', 'projects:read', 'clients:read', 'sites:read', 'reports:read', 'connect:use', 'inhouse:approve-cmd'],
  // BOM roles: only BOM permissions, no Recce projects, clients or sites.
  BOM_ADMIN: ['dashboard:view', 'bom:admin'],
  BOM_OPERATIONS: ['dashboard:view', 'bom:design'],
  BOM_INVENTORY: ['dashboard:view', 'bom:inventory'],
};

export const permissionsFor = (role: Role): readonly Permission[] => ROLE_PERMISSIONS[role];

// Where each role lands after login (web).
export const ROLE_HOME: Record<Role, string> = {
  SUPER_ADMIN: '/admin/dashboard',
  BD: '/bd/dashboard',
  // Active flow: Client Servicing creates leads and assigns the Recce team (My Orders kept, not in the menu).
  CLIENT_SERVICING: '/create-project',
  RECCE_COORDINATOR: '/operations/dashboard',
  RECCE_EXECUTIVE: '/dashboard', // mobile-only; the Flutter app routes it to /recce
  VENDOR: '/dashboard', // mobile-only; the Flutter app routes it to /vendor
  OPERATIONS: '/operations/dashboard',
  FINANCE: '/finance/dashboard',
  MANAGEMENT: '/admin/dashboard',
  OPERATION_HEAD: '/operation-head/dashboard',
  CMD: '/cmd/dashboard',
  BOM_ADMIN: '/bom/dashboard',
  BOM_OPERATIONS: '/bom/dashboard',
  BOM_INVENTORY: '/bom/dashboard',
};


// Which client app each role signs in on. Recce field staff are mobile-only; everyone else uses the web CRM.
// SUPER_ADMIN may also sign in on the phone: the app then shows only the Media catalog screens and the profile (2026-11-24).
export type Platform = 'web' | 'mobile';
export const ROLE_PLATFORMS: Record<Role, readonly Platform[]> = {
  SUPER_ADMIN: ['web', 'mobile'],
  BD: ['web'],
  CLIENT_SERVICING: ['web'],
  RECCE_COORDINATOR: ['web'],
  RECCE_EXECUTIVE: ['mobile'],
  VENDOR: ['mobile'],
  OPERATIONS: ['web'],
  FINANCE: ['web'],
  MANAGEMENT: ['web'],
  OPERATION_HEAD: ['web'],
  CMD: ['web'],
  BOM_ADMIN: ['web'],
  BOM_OPERATIONS: ['web'],
  BOM_INVENTORY: ['web'],
};

// Roles a person may pick when self-registering, per app. Management/coordinator accounts are created by an admin.
// SUPER_ADMIN is only accepted while no active super admin exists (first-run bootstrap); see auth.service register().
export const SELF_REGISTER_ROLES: Record<Platform, readonly Role[]> = {
  web: ['BD', 'CLIENT_SERVICING', 'OPERATIONS', 'SUPER_ADMIN', 'OPERATION_HEAD', 'CMD', 'BOM_ADMIN', 'BOM_OPERATIONS', 'BOM_INVENTORY'],
  // Vendors are onboarded through the vendor master (vendor logins), never by self-registration.
  mobile: ['RECCE_EXECUTIVE'],
};

// The role cards on the sign-in screens. The card a person picks must match the role their account was registered with.
export const LOGIN_ROLE_KEYS = ['BD', 'CLIENT_SERVICING', 'RECCE', 'VENDOR', 'OPERATIONS', 'ADMIN', 'OPERATION_HEAD', 'CMD', 'BOM_ADMIN', 'BOM_OPERATIONS', 'BOM_INVENTORY'] as const;
export type LoginRoleKey = (typeof LOGIN_ROLE_KEYS)[number];
export const LOGIN_ROLE_GROUPS: Record<LoginRoleKey, readonly Role[]> = {
  BD: ['BD'],
  RECCE: ['RECCE_EXECUTIVE'],
  VENDOR: ['VENDOR'],
  OPERATIONS: ['OPERATIONS', 'RECCE_COORDINATOR'],
  CLIENT_SERVICING: ['CLIENT_SERVICING'],
  ADMIN: ['SUPER_ADMIN', 'MANAGEMENT'],
  OPERATION_HEAD: ['OPERATION_HEAD'],
  CMD: ['CMD'],
  BOM_ADMIN: ['BOM_ADMIN'],
  BOM_OPERATIONS: ['BOM_OPERATIONS'],
  BOM_INVENTORY: ['BOM_INVENTORY'],
};

// Numeric user type shown to clients, derived from the role (never stored): 0 Admin, 1 Operations / Recce operations,
// 2 BD, 3 Client Servicing, 4 field staff (Recce executive, Vendor). Finance has no login card, so no type.
export const USER_TYPE_BY_ROLE: Record<Role, 0 | 1 | 2 | 3 | 4 | null> = {
  SUPER_ADMIN: 0,
  MANAGEMENT: 0,
  OPERATIONS: 1,
  RECCE_COORDINATOR: 1,
  BD: 2,
  CLIENT_SERVICING: 3,
  RECCE_EXECUTIVE: 4,
  VENDOR: 4,
  FINANCE: null,
  OPERATION_HEAD: 1,
  CMD: 0,
  BOM_ADMIN: null,
  BOM_OPERATIONS: null,
  BOM_INVENTORY: null,
};
export const userTypeOf = (role: Role) => USER_TYPE_BY_ROLE[role];
