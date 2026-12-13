export interface SecretStore {
  get(secretRef: string): Promise<string | null>;
  set(secretRef: string, value: string): Promise<void>;
  delete(secretRef: string): Promise<void>;
  has(secretRef: string): Promise<boolean>;
}

export class InMemorySecretStore implements SecretStore {
  private readonly secrets = new Map<string, string>();

  async get(secretRef: string): Promise<string | null> {
    return this.secrets.get(secretRef) ?? null;
  }

  async set(secretRef: string, value: string): Promise<void> {
    this.secrets.set(secretRef, value);
  }

  async delete(secretRef: string): Promise<void> {
    this.secrets.delete(secretRef);
  }

  async has(secretRef: string): Promise<boolean> {
    return this.secrets.has(secretRef);
  }
}
