// `oidc-provider` no trae tipos y no se agrega @types (sin dependencias nuevas, AUT-6): se declara
// la superficie mínima. Todo lo demás de la librería queda `any` y SOLO se toca desde `src/oidc/`
// (regla de lint `no-restricted-imports`).
declare module 'oidc-provider' {
  export const errors: {
    InvalidGrant: new (detail?: string, description?: string) => Error;
    InvalidTarget: new (detail?: string) => Error;
    [name: string]: unknown;
  };
  export const interactionPolicy: any;
  export class Provider {
    constructor(issuer: string, configuration: unknown);
    [member: string]: any;
  }
  export default Provider;
}
