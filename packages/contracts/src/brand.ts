declare const sha256HexBrand: unique symbol;
declare const matchKeyBrand: unique symbol;

export type Sha256Hex = string & { readonly [sha256HexBrand]: 'Sha256Hex' };
export type MatchKey = string & { readonly [matchKeyBrand]: 'MatchKey' };

export function asSha256Hex(raw: string): Sha256Hex {
  return raw as Sha256Hex;
}

export function asMatchKey(raw: string): MatchKey {
  return raw as MatchKey;
}
