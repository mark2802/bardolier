/** `network join` / `network list` payloads — `cli-spec.md` §6 (Networks). */

export type NetworkDifferenceRow = {
  option: 'internal' | 'subnet'
  recorded: string
  actual: string
}

export type NetworkRow = {
  /** Docker's exact network name. */
  name: string
  internal: boolean
  /** Null = Docker picks one. */
  subnet: string | null
  /** The dev container's extra DNS names on it, sorted. */
  aliases: string[]
  /** Null when Docker is unavailable. */
  exists: boolean | null
  /** Null unless it exists; false when `differences` is non-empty. */
  matches: boolean | null
  differences: NetworkDifferenceRow[]
}

export type NetworkListOutput = {
  project: string
  networks: NetworkRow[]
}

export type NetworkJoinOutput = {
  project: string
  network: string
  /** The state asked for, now recorded; false after `--off`. */
  joined: boolean
  /** False when the entry already was exactly this. */
  changed: boolean
  /** The recorded options; false / null / [] after `--off`. */
  internal: boolean
  subnet: string | null
  aliases: string[]
}
