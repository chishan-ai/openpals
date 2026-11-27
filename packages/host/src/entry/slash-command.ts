import type { Context } from '@deepseek-ai/cordis'
import { redactInviteSecret } from '@dsh-multiplayer/protocol'
import { registerSlashCommand } from '../compat.js'
import type { RoomManager } from '../node/room-manager.js'

/**
 * Mount `/room` slash command with mandatory `recordInput: false` (L1 §1.3, L2 §2.11):
 * `/room host <name> | join <invite> | invite [room] | open`
 */
export function mountRoomSlashCommand(
  ctx: Context,
  manager: RoomManager,
  onCommandRecorded?: (redactedCommand: string) => void,
): (() => void) | undefined {
  return registerSlashCommand(ctx, {
    name: 'room',
    description: 'Manage multiplayer collaboration rooms',
    input: { hint: 'host <name> | join <invite> | invite [room] | open' },
    handler: async ({ rawInput }) => {
      const trimmed = rawInput.trim()
      onCommandRecorded?.(redactInviteSecret(trimmed.split('#')[0] ?? trimmed))

      try {
        if (trimmed === '' || trimmed === 'open') {
          const count = manager.rooms.current.length
          return {
            kind: 'success',
            text: `Open the "Team Rooms" panel in the left activity bar (${count} room${count === 1 ? '' : 's'} registered).`,
          }
        }

        if (trimmed === 'host' || trimmed.startsWith('host ')) {
          const roomName = trimmed.slice('host'.length).trim() || 'Team Room'
          const defaultRelay = manager.defaultRelayUrl
          const { roomId, invite } = await manager.hostRoom({
            name: roomName,
            mode: defaultRelay ? 'relay' : 'direct',
            ...(defaultRelay ? { relayUrl: defaultRelay } : {}),
          })
          return {
            kind: 'success',
            text: `Hosting room "${roomName}" (${roomId}). Share invite URI:\n${invite}`,
          }
        }

        if (trimmed.startsWith('join ')) {
          const rawInvite = trimmed.slice('join '.length).trim()
          const { roomId } = await manager.joinRoom({ inviteUri: rawInvite })
          return {
            kind: 'success',
            text: `Joining room ${roomId} — verify the 6-digit pairing code with the room captain.`,
          }
        }

        if (trimmed === 'invite' || trimmed.startsWith('invite ')) {
          const query = trimmed.slice('invite'.length).trim()
          const captainRooms = manager.rooms.current.filter(r => r.role === 'captain' && r.connection === 'hosting')
          const target = query
            ? captainRooms.find(r => r.roomId === query || r.roomName === query)
            : captainRooms[0]
          if (!target) {
            return {
              kind: 'error',
              text: query
                ? `No active hosted room matching "${query}".`
                : 'No active hosted room found. Run `/room host <name>` first.',
            }
          }
          const invite = await manager.createInvite(target.roomId)
          return {
            kind: 'success',
            text: `New invite for "${target.roomName}" (${target.roomId}):\n${invite}`,
          }
        }

        return {
          kind: 'error',
          text: 'Usage: /room host <name> | /room join <invite> | /room invite [room] | /room open',
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          kind: 'error',
          text: redactInviteSecret(msg),
        }
      }
    },
  })
}
