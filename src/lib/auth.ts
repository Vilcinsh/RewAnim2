import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { displayName, findUserByCredentials, getDisplayName } from './users';
import { authConfig } from './auth.config';

export const { handlers, signIn, signOut, auth } = NextAuth({
  ...authConfig,
  callbacks: {
    ...authConfig.callbacks,
    // The name in the login cookie is frozen at sign-in; read the current one
    // (an admin may have changed the nickname) every time a session is used.
    async session(params) {
      const session = await authConfig.callbacks!.session!(params);
      const id = Number(params.token?.sub);
      if (session.user && Number.isInteger(id)) session.user.name = getDisplayName(id) ?? session.user.name;
      return session;
    },
  },
  providers: [
    Credentials({
      credentials: {
        username: { label: 'Username', type: 'text' },
        password: { label: 'Password', type: 'password' },
      },
      authorize(credentials) {
        if (!credentials?.username || !credentials?.password) return null;
        const user = findUserByCredentials(
          credentials.username as string,
          credentials.password as string
        );
        if (!user) return null;
        return {
          id: String(user.id),
          name: displayName(user),
          role: user.role,
        };
      },
    }),
  ],
});
