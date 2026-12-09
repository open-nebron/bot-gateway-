import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import {
  getBotCommandsCollection,
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
} from '../../plugins/mongo.js';
import { NotFoundError } from '../../utils/errors.js';

export const APP_DIRECTORY_CATEGORIES = ['Moderation', 'Games', 'Utility', 'AI'] as const;

export interface DirectoryRouteDeps {
  db?: Db;
}

const listQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  category: z.string().trim().max(40).optional(),
  featured: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).max(1000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(60).optional().default(24),
});

export function createDirectoryRoutes(deps: DirectoryRouteDeps = {}): FastifyPluginAsync {
  const resolveDb = () => deps.db ?? getDb();

  return async (app: FastifyInstance) => {
    app.get(
      '/directory/apps',
      {
        schema: {
          description: 'Public paginated App Directory listing bots published with isPublic=true',
          tags: ['Directory'],
        },
      },
      async (request) => {
        const db = resolveDb();
        const query = listQuerySchema.parse(request.query ?? {});

        const filter: Record<string, any> = { isPublic: true };
        if (query.category && query.category.toLowerCase() !== 'all') {
          filter.category = query.category;
        }
        if (query.featured === 'true') {
          filter.featured = true;
        }
        if (query.q && query.q.length > 0) {
          const escaped = query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          filter.$or = [
            { name: { $regex: escaped, $options: 'i' } },
            { description: { $regex: escaped, $options: 'i' } },
          ];
        }

        const botsCol = getBotsCollection(db);
        const installsCol = getBotInstallsCollection(db);

        const total = await botsCol.countDocuments(filter);
        const docs = await botsCol
          .find(filter)
          .sort({ featured: -1, createdAt: -1 })
          .skip((query.page - 1) * query.limit)
          .limit(query.limit)
          .toArray();

        const apps = await Promise.all(
          docs.map(async (doc) => {
            const id = doc._id ? doc._id.toString() : '';
            const installCount = id
              ? await installsCol.countDocuments({ botId: id }).catch(() => 0)
              : 0;
            return {
              id,
              name: doc.name,
              description: doc.description || '',
              avatarUrl: doc.avatarUrl ?? null,
              flags: doc.flags ?? 0,
              user_app_scopes: doc.user_app_scopes ?? [],
              isVerified: Boolean(doc.isVerified),
              isPublic: Boolean(doc.isPublic),
              featured: Boolean(doc.featured),
              category: doc.category || 'Utility',
              installCount,
              isBot: true as const,
              createdAt:
                doc.createdAt instanceof Date
                  ? doc.createdAt.toISOString()
                  : String(doc.createdAt ?? ''),
            };
          })
        );

        return {
          apps,
          total,
          page: query.page,
          limit: query.limit,
          hasMore: query.page * query.limit < total,
          categories: [...APP_DIRECTORY_CATEGORIES],
        };
      }
    );

    app.get(
      '/directory/apps/:id',
      {
        schema: {
          description: 'Public detail view for a bot/app in the directory including commands',
          tags: ['Directory'],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        if (!ObjectId.isValid(id)) {
          throw new NotFoundError('App not found', 'app_not_found');
        }

        const db = resolveDb();
        const doc = await getBotsCollection(db).findOne({ _id: new ObjectId(id) });
        if (!doc) {
          throw new NotFoundError('App not found', 'app_not_found');
        }

        const [installCount, commands] = await Promise.all([
          getBotInstallsCollection(db).countDocuments({ botId: id }).catch(() => 0),
          getBotCommandsCollection(db).find({ botId: id }).toArray(),
        ]);

        return {
          app: {
            id: doc._id ? doc._id.toString() : id,
            name: doc.name,
            description: doc.description || '',
            avatarUrl: doc.avatarUrl ?? null,
            flags: doc.flags ?? 0,
            user_app_scopes: doc.user_app_scopes ?? [],
            isVerified: Boolean(doc.isVerified),
            isPublic: Boolean(doc.isPublic),
            featured: Boolean(doc.featured),
            category: doc.category || 'Utility',
            installCount,
            isBot: true as const,
            createdAt:
              doc.createdAt instanceof Date
                ? doc.createdAt.toISOString()
                : String(doc.createdAt ?? ''),
          },
          commands: commands.map((c) => ({
            id: c._id ? c._id.toString() : '',
            name: c.name,
            description: c.description,
            type: c.type ?? 'slash',
            options: c.options ?? [],
          })),
        };
      }
    );
  };
}
