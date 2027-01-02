import {
  Injectable,
  Inject,
  NotFoundException,
  BadRequestException,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { eq, and, desc, count, sql } from 'drizzle-orm';
import { DRIZZLE_DB } from '../../database/database.module';
import type { DrizzleDb } from '../../database/database.module';
import { playlist, videos } from '../../database/schema';
import { lockOwnerQuota } from '../videos/upload-session.store';
import type { Playlist } from '../../database/schema';
import { CreatePlaylistDto } from './dto/create-playlist.dto';
import { UpdatePlaylistDto } from './dto/update-playlist.dto';
import { CACHE_KEYS } from '../../common/cache-keys';

export interface PlaylistResponse {
  id: string;
  userId: string;
  name: string;
  description: string | null;
  playlistLimit: number;
  totalVideos: number;
  createdAt: Date;
}

@Injectable()
export class PlaylistService {
  private readonly logger = new Logger(PlaylistService.name);
  private readonly DEFAULT_PLAYLIST_LIMIT = 10;

  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Safely serialize Drizzle playlist record to API response
   */
  private serializePlaylist(record: Playlist): PlaylistResponse {
    return {
      id: record.id,
      userId: record.user_id,
      name: record.name,
      description: record.description,
      playlistLimit: record.playlist_limit,
      totalVideos: record.total_videos,
      createdAt: record.created_at,
    };
  }

  /**
   * Create a playlist with strict quota enforcement and concurrent protection
   */
  async createPlaylist(
    userId: string,
    dto: CreatePlaylistDto,
  ): Promise<PlaylistResponse> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    return await this.db.transaction(async (tx) => {
      // 1. Acquire transaction advisory lock on user's quota key to prevent concurrent bypass
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${CACHE_KEYS.playlistQuotaLock(userId)}))`,
      );

      // 2. Count current playlists owned by this user
      const [currentCountResult] = await tx
        .select({ value: count() })
        .from(playlist)
        .where(eq(playlist.user_id, userId));

      const currentCount = currentCountResult?.value || 0;

      if (currentCount >= this.DEFAULT_PLAYLIST_LIMIT) {
        throw new BadRequestException(
          `Playlist quota exceeded. You have reached the maximum allowed limit of ${this.DEFAULT_PLAYLIST_LIMIT} playlists.`,
        );
      }

      // 3. Insert new playlist
      const [inserted] = await tx
        .insert(playlist)
        .values({
          user_id: userId,
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          playlist_limit: this.DEFAULT_PLAYLIST_LIMIT,
          total_videos: 0,
        })
        .returning();

      return this.serializePlaylist(inserted);
    });
  }

  /**
   * List all playlists owned by the authenticated user
   */
  async listPlaylists(userId: string): Promise<PlaylistResponse[]> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    const records = await this.db
      .select()
      .from(playlist)
      .where(eq(playlist.user_id, userId))
      .orderBy(desc(playlist.created_at));

    return records.map((p) => this.serializePlaylist(p));
  }

  /**
   * Fetch a single playlist by ID (enforcing user ownership)
   */
  async getPlaylist(userId: string, id: string): Promise<PlaylistResponse> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    const records = await this.db
      .select()
      .from(playlist)
      .where(and(eq(playlist.id, id), eq(playlist.user_id, userId)))
      .limit(1);

    if (records.length === 0) {
      throw new NotFoundException('Playlist not found');
    }

    return this.serializePlaylist(records[0]);
  }

  /**
   * Update an existing playlist (enforcing user ownership)
   */
  async updatePlaylist(
    userId: string,
    id: string,
    dto: UpdatePlaylistDto,
  ): Promise<PlaylistResponse> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    // Verify ownership first
    await this.getPlaylist(userId, id);

    const updatePayload: { name?: string; description?: string | null } = {};
    if (dto.name !== undefined) {
      updatePayload.name = dto.name.trim();
    }
    if (dto.description !== undefined) {
      updatePayload.description = dto.description.trim() || null;
    }

    const [updated] = await this.db
      .update(playlist)
      .set(updatePayload)
      .where(and(eq(playlist.id, id), eq(playlist.user_id, userId)))
      .returning();

    return this.serializePlaylist(updated);
  }

  // Internal, single-snapshot comparison only. A missing legacy proof cannot
  // establish whether an old counter was incremented, even for failed videos.
  async reportMembershipDrift(userId: string) {
    if (!userId) throw new UnauthorizedException('Authentication required');

    const rows = await this.db
      .select({
        playlistId: playlist.id,
        storedTotal: playlist.total_videos,
        countedTotal: sql<number>`(
          SELECT count(*)::int FROM playlist_memberships m
          JOIN videos v ON v.id = m.video_id
          WHERE m.playlist_id = playlist.id AND v.playlist_id = playlist.id
            AND v.user_id = playlist.user_id
        )`,
        unverifiedTotal: sql<number>`(
          SELECT count(*)::int FROM videos v
          WHERE v.playlist_id = playlist.id AND v.user_id = playlist.user_id
            AND v.status <> 'uploading'
            AND NOT EXISTS (
              SELECT 1 FROM playlist_memberships m
              WHERE m.video_id = v.id AND m.playlist_id = playlist.id
            )
        ) + (
          SELECT count(*)::int FROM video_deletion_reviews r
          WHERE r.playlist_id = playlist.id AND r.user_id = playlist.user_id
            AND r.membership_unverified
        )`,
      })
      .from(playlist)
      .where(eq(playlist.user_id, userId));
    return rows.map((row) => ({
      ...row,
      needsReview:
        row.storedTotal !== row.countedTotal || row.unverifiedTotal > 0,
    }));
  }

  /**
   * Delete a playlist (enforcing user ownership)
   */
  async deletePlaylist(
    userId: string,
    id: string,
  ): Promise<{ success: boolean; id: string }> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required');
    }

    return this.db.transaction(async (tx) => {
      await lockOwnerQuota(tx, userId);
      // ON DELETE SET NULL touches all linked videos. Acquire these locks
      // before the playlist lock, in the same order as completion/deletion.
      await tx
        .select({ id: videos.id })
        .from(videos)
        .where(and(eq(videos.playlist_id, id), eq(videos.user_id, userId)))
        .orderBy(videos.id)
        .for('update');
      const [deleted] = await tx
        .delete(playlist)
        .where(and(eq(playlist.id, id), eq(playlist.user_id, userId)))
        .returning({ id: playlist.id });
      if (!deleted) throw new NotFoundException('Playlist not found');
      return { success: true, id };
    });
  }
}
