import { CryptographyClient, KeyClient } from '@azure/keyvault-keys';
import { DefaultAzureCredential } from '@azure/identity';
import type { KeyProvider } from './crypto';

/**
 * Azure Key Vault key provider: data keys are wrapped with an RSA key (RSA-OAEP-256) that never
 * leaves Key Vault. The hub identity needs the "Key Vault Crypto User" role.
 * (unvalidated against a live vault in this repo's tests; API per @azure/keyvault-keys CryptographyClient)
 */
export class KeyVaultKeyProvider implements KeyProvider {
  readonly id: string;
  readonly #client: CryptographyClient;

  private constructor(id: string, client: CryptographyClient) {
    this.id = id;
    this.#client = client;
  }

  static async connect(vaultUrl: string, keyName: string): Promise<KeyVaultKeyProvider> {
    const credential = new DefaultAzureCredential();
    const key = await new KeyClient(vaultUrl, credential).getKey(keyName);
    if (!key.id) throw new Error(`Key Vault key ${keyName} has no id`);
    return new KeyVaultKeyProvider(`kv:${key.id}`, new CryptographyClient(key.id, credential));
  }

  async wrap(dek: Uint8Array): Promise<string> {
    const result = await this.#client.wrapKey('RSA-OAEP-256', dek);
    return Buffer.from(result.result).toString('base64');
  }

  async unwrap(wrapped: string): Promise<Uint8Array> {
    const result = await this.#client.unwrapKey('RSA-OAEP-256', Buffer.from(wrapped, 'base64'));
    return result.result;
  }
}
