import type { Readable } from 'node:stream'

export interface BundleCliCommand {
  readonly mode: 'host' | 'join' | 'help'
  readonly roomName?: string
  readonly relayUrl?: string
  readonly tunnel?: 'cloudflared'
  readonly inviteUri?: string
  readonly profile: string
  readonly port?: string
  readonly host?: string
  readonly noOpen: boolean
}

export declare function stripInviteFragmentForLog(text: string): string

export declare function parseBundleCliArgs(argv: readonly string[]): BundleCliCommand

export declare function isPluginMountedInConfigDump(configDump: string): boolean

export declare function buildChildLaunchSpec(
  cmd: BundleCliCommand,
  resolvedInviteUri?: string,
  baseEnv?: NodeJS.ProcessEnv,
): { dshArgs: string[]; env: NodeJS.ProcessEnv; safeBanner: string }

export declare function readSecretInviteLine(
  input: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => void },
  promptWriter?: (text: string) => void,
): Promise<string>
