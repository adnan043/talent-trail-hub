import type {QueryClient} from '@tanstack/react-query';
import {
  createRootRouteWithContext,
  createRoute,
  type ErrorComponentProps,
  Link,
  lazyRouteComponent,
  Outlet,
  useMatches,
  useNavigate,
  useRouter,
  useRouterState,
} from '@tanstack/react-router';
import {type ComponentType, useEffect, useRef, useState} from 'react';
import {useQuery} from '@tanstack/react-query';

import type {Abilities} from '../lib/types';
import {siteFetch} from '../platform/browser';
import {
  auditQuery,
  firstAuditQuery,
  firstUsersQuery,
  healthQuery,
  meQuery,
  permissionsQuery,
  rolesQuery,
  sessionsQuery,
  siteQuery,
  twoFactorQuery,
  usersQuery,
} from './queries';
import {ADMIN_NAV, adminRoutes, SETTINGS_NAV_ITEM} from './admin/routes';
import {activityQuery, moderationQuery, overviewQuery} from './admin/queries';
import {EMPLOYER_NAV, employerRoutes} from './employer/routes';
import {myJobsQuery} from './employer/queries';
import {myApplicationsQuery} from './applicants/queries';
import {applicantProfileQuery, ownPhotoUrl} from './applicants/profile-queries';
import {ProfilePhoto} from './applicants/profile-parts';
import {welcomeSearch} from './applicants/WelcomeScreen';
import {CommandSearch} from './CommandSearch';
import {searchScreens} from './search-screens';
import {useMe, useSite} from './shared';
import {
  Avatar,
  Button,
  buttonClass,
  ConfirmProvider,
  EmptyState,
  Icon,
  IconButton,
  type IconName,
  initials,
  LoadingBlock,
  Menu,
  ToastProvider,
} from './ui';

/**
 * The portal's screens: a TanStack Router app under `/dashboard` (basepath),
 * served by `src/pages/portal/[...path].astro` (signed-in users only), with
 * data from the Site API through TanStack Query. Links INSIDE the portal use
 * `<Link>`; links to the website (`/`, `/account/…`) are plain
 * `<a href>`.
 *
 * Add a screen (all five, every time):
 *   1. its reads as `queryOptions` in `queries.ts`, used by the screen with `useQuery(x)`;
 *   2. the component in `screens/<name>.tsx` (a named export);
 *   3. a `createRoute` below: literal `path`, `staticData.title` (the top bar
 *      and the tab), a `loader` that warms its queries, and the component
 *      LAZY (`lazyRouteComponent(() => import('./screens/<name>'), 'Name')`)
 *      so its code loads on first use (or on hover), never in the first bundle;
 *   4. its route in `routeTree`;
 *   5. one item in `NAV_GROUPS` if it belongs in the sidebar.
 * Never a plain `<a href>` to a portal path: it reloads the whole app.
 */

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    /** The screen's name: the top bar's `<h1>` and the tab's title. */
    title?: string;
  }
}

/**
 * Warm a screen's queries before it renders (on navigation, and on hover via
 * `defaultPreload: 'intent'`). A failed read is NOT thrown: the screen shows
 * the error in place from the same query, as it always has.
 */
const warm = (...reads: Promise<unknown>[]) => Promise.all(reads.map(read => read.catch(() => undefined))).then(() => undefined);

/** While a slow screen loads (after `defaultPendingMs`). */
export function RoutePending() {
  return (
    <div className="app-page">
      <LoadingBlock rows={4} />
    </div>
  );
}

/** A screen that failed to render or to load its code (an old tab after a Publish: reload). */
export function RouteError({error}: ErrorComponentProps) {
  const router = useRouter();
  const failure = error instanceof Error ? error : new Error('Something went wrong.');
  const stale = /dynamically imported module|module script|Importing a module/i.test(failure.message);
  return (
    <div className="app-page">
      <EmptyState
        icon={stale ? 'refresh' : 'alert'}
        title={stale ? 'This dashboard was updated' : 'This screen could not load'}
        action={
          <Button variant="secondary" icon="refresh" onClick={() => (stale ? window.location.reload() : void router.invalidate())}>
            {stale ? 'Reload' : 'Try again'}
          </Button>
        }>
        {stale ? 'Reload to get the new version.' : failure.message}
      </EmptyState>
    </div>
  );
}

/** `employer`: hidden in single-company mode (the employer area is 404 there). */
/** `hideForAbility`: hidden for visitors who have it (the admin has the board's own screens instead). */
/** `badge`: a small component beside the label (a waiting count); rendered only when the item shows. */
/** `anyAbility`: shown when the visitor has at least one of these (a screen of tabs, each with its own ability). */
/** `tabs`: the screens inside this one (Settings → Branding, …): not in the sidebar, but ⌘K finds them (a tab's `ability` gates it there). */
export type NavItem = {
  to: string;
  label: string;
  icon: IconName;
  exact?: boolean;
  ability?: keyof Abilities;
  anyAbility?: readonly (keyof Abilities)[];
  employer?: boolean;
  hideForAbility?: keyof Abilities;
  badge?: ComponentType;
  tabs?: readonly {to: string; label: string; ability?: keyof Abilities}[];
};

/**
 * The sidebar, in groups. `ability` hides an item the visitor may not use;
 * that only HIDES it, the route's guard is the enforcement. A group with no
 * visible item is not shown.
 */
/**
 * `for`: a group only an applicant account sees (`applicant`), or one it never sees
 * (`not-applicant`): an account is a job seeker OR a company (src/lib/types-profile.ts).
 */
type NavGroup = {label: string; items: NavItem[]; for?: 'applicant' | 'not-applicant'};

const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Workspace',
    items: [
      {to: '/', label: 'Dashboard', icon: 'dashboard', exact: true},
      {to: '/account', label: 'Your account', icon: 'user'},
    ],
  },
  // The job seeker's own profile and applications (staff see every applicant under the admin's group instead).
  {
    label: 'Job search',
    for: 'applicant',
    items: [
      {to: '/profile', label: 'My profile', icon: 'file'},
      {to: '/my-applications', label: 'My applications', icon: 'briefcase'},
    ],
  },
  // The job board: the employer's area, then the admin's (src/portal/employer/, src/portal/admin/).
  ...EMPLOYER_NAV.map(group => ({...group, for: 'not-applicant' as const})),
  ...ADMIN_NAV,
  {
    label: 'Site',
    items: [
      {to: '/users', label: 'Users', icon: 'users', ability: 'manageUsers'},
      {to: '/roles', label: 'Roles', icon: 'shield', ability: 'manageRoles'},
      {to: '/activity', label: 'Activity', icon: 'activity', ability: 'readAudit'},
      SETTINGS_NAV_ITEM,
    ],
  },
];

/** The screen's title for the top bar and the tab: the deepest route's `staticData.title`. */
function useScreenTitle() {
  const matches = useMatches();
  return [...matches].reverse().find(match => match.staticData.title)?.staticData.title ?? 'Dashboard';
}

/**
 * After every in-app navigation (never the first load): the tab title says
 * where you are, and focus moves to the screen's `<h1>` so keyboard and
 * screen reader users start at the new screen (it is read out), as after a
 * page load.
 */
function useNavigationFocus(title: string, siteName: string | undefined) {
  const heading = useRef<HTMLHeadingElement>(null);
  const resolved = useRouterState({select: s => s.resolvedLocation?.pathname});
  const first = useRef(true);
  // "<title> · <site>", as App.astro writes it on the first load.
  const [fallbackName] = useState(() => document.title.split(' · ').slice(1).join(' · ') || 'My site');
  useEffect(() => {
    document.title = `${title} · ${siteName ?? fallbackName}`;
  }, [title, siteName, fallbackName]);
  useEffect(() => {
    if (!resolved) return;
    if (first.current) {
      first.current = false;
      return;
    }
    heading.current?.focus({preventScroll: true});
  }, [resolved]);
  return {heading, resolved};
}

/** The job seeker's photo, name and email, at the top of the sidebar. */
function ApplicantSideCard() {
  const answer = useQuery(applicantProfileQuery);
  const profile = answer.data?.profile;
  if (!profile) return null;
  return (
    <div className="app-side-profile">
      <span className="app-side-photo">
        <ProfilePhoto src={ownPhotoUrl(profile.photoVersion)} name={profile.name} size="md" />
      </span>
      <span className="app-side-name">{profile.name}</span>
      <span className="app-side-hint">{profile.email}</span>
    </div>
  );
}

/**
 * The app shell: a full-height sidebar (brand, grouped nav, way back to the
 * website), a top bar (screen title, the user's menu) and the screen
 * in between; a drawer with a scrim on small screens. Every screen renders
 * inside it, with toasts (`useToast`) and confirmations (`useConfirm`)
 * mounted once here. Nothing here reloads the page.
 */
export const rootRoute = createRootRouteWithContext<{queryClient: QueryClient}>()({
  component: function Root() {
    return (
      <ToastProvider>
        <ConfirmProvider>
          <Shell />
        </ConfirmProvider>
      </ToastProvider>
    );
  },
  notFoundComponent: () => (
    <div className="app-page">
      <EmptyState
        icon="search"
        title="This page does not exist"
        action={
          <Link className={buttonClass({variant: 'secondary'})} to="/">
            Back to the overview
          </Link>
        }>
        The link may be old, or the page was moved.
      </EmptyState>
    </div>
  ),
});

/**
 * Sign out, then open a plain sign-in page. Reloading the current address instead (the platform's
 * `logout()`) would send the next person who signs in back to this screen, which may be one only
 * the account that just left can use (an admin page shown to a job seeker as "no access").
 */
async function signOutToLogin(): Promise<void> {
  await siteFetch('/site-api/auth/logout', {method: 'POST'}).catch(() => null);
  window.location.replace('/account/login/');
}

function Shell() {
  const me = useMe();
  const site = useSite();
  const navigate = useNavigate();
  const title = useScreenTitle();
  const siteName = site.data?.site?.name;
  const {heading, resolved} = useNavigationFocus(title, siteName);
  const pathname = useRouterState({select: state => state.location.pathname});
  const [open, setOpen] = useState(false);
  // Signing out leaves the page, so pending never needs resetting.
  const [signingOut, setSigningOut] = useState(false);
  const viewer = me.data?.viewer;
  const abilities = me.data?.abilities;
  const kind = me.data?.account?.kind;
  // Signed out meanwhile (or never signed in, in the editor Preview, where
  // the host page cannot see the session): go and sign in, then come back.
  const signedOut = viewer !== undefined && viewer.state !== 'user';
  useEffect(() => {
    if (!signedOut) return;
    const back = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
    window.location.replace(`/account/login/?next=${back}`);
  }, [signedOut]);
  // The drawer closes on navigation and on Esc.
  useEffect(() => setOpen(false), [resolved]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
  if (signedOut) return null;

  const name = siteName ?? 'My site';
  const logo = site.data?.site?.logo;
  // Admin and company accounts get the Vela dashboard (src/styles/dashboard-vela.css); a job
  // seeker keeps their own light shell.
  const vela = kind !== 'applicant';
  const groups = visibleGroups(me.data, kind);
  const crumbs = crumbsFor(groups, pathname, title);
  const isStaff = Boolean(abilities?.readBoardReports || abilities?.manageJobs || abilities?.moderateJobs || abilities?.manageUsers);
  // The account menus' names start with what the trigger shows (audit UI-14, voice control).
  const menuName = (shown: (string | null | undefined)[]) => {
    const text = shown.filter(Boolean).join(' ');
    return signingOut ? 'Signing out…' : text ? `${text}, account menu` : 'Account menu';
  };
  const accountItems = [
    {label: 'Your account', icon: 'user' as const, onSelect: () => void navigate({to: '/account'})},
    {label: 'Back to the website', icon: 'globe' as const, onSelect: () => window.location.assign('/')},
    'separator' as const,
    {
      label: 'Sign out',
      icon: 'log-out' as const,
      onSelect: () => {
        setSigningOut(true);
        void signOutToLogin();
      },
    },
  ];
  return (
    // A job seeker's dashboard has a white sidebar card with a grey border (app.css `[data-side='light']`).
    <div
      className="app-shell"
      data-nav-open={open ? '' : undefined}
      data-side={kind === 'applicant' ? 'light' : undefined}
      data-skin={vela ? 'vela' : undefined}>
      <aside className="app-sidebar" aria-label="Sidebar">
        <a className="app-brand" href="/">
          {logo ? (
            <img className="app-brand-logo" src={logo} alt={name} width={200} height={36} />
          ) : (
            <>
              <span className="app-brand-mark">{initials(name) || '·'}</span>
              <span className="app-brand-name">{name}</span>
            </>
          )}
          {vela && me.data && <i className="app-brand-pill">{isStaff ? 'Admin' : 'Company'}</i>}
        </a>
        {kind === 'applicant' && <ApplicantSideCard />}
        <nav className="app-nav" aria-label="Dashboard">
          {groups.map(group => (
            <div className="app-nav-group" key={group.label}>
              <p className="app-nav-label">{group.label}</p>
              {group.items.map(item => (
                <Link key={item.to} to={item.to} className="app-nav-link" activeOptions={{exact: item.exact ?? false}}>
                  <Icon name={item.icon} size={18} />
                  {item.label}
                  {item.badge && <item.badge />}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        {vela && viewer && (
          <div className="app-side-foot">
            <a className="app-nav-link" href="/">
              <Icon name="arrow-up-right" size={18} />
              View website
            </a>
            <div className="app-me">
              <Menu
                label={menuName([viewer.name, viewer.email])}
                align="start"
                disabled={signingOut}
                trigger={
                  <>
                    {signingOut ? <span className="spinner" aria-hidden="true" /> : <Avatar name={viewer.name ?? ''} size="sm" />}
                    <span className="app-me-text">
                      <b>{signingOut ? 'Signing out…' : viewer.name}</b>
                      <small>{viewer.email}</small>
                    </span>
                    <Icon name="chevrons-up-down" size={16} />
                  </>
                }
                items={accountItems}
              />
            </div>
          </div>
        )}
      </aside>
      <button type="button" className="app-scrim" aria-label="Close the menu" tabIndex={-1} onClick={() => setOpen(false)} />

      <div className="app-main">
        <header className="app-topbar">
          <IconButton
            className="app-menu-button"
            icon={open ? 'x' : 'menu'}
            label={open ? 'Close the menu' : 'Open the menu'}
            aria-expanded={open}
            onClick={() => setOpen(value => !value)}
          />
          {vela ? (
            <div className="app-crumbs">
              <nav aria-label="Breadcrumb">
                {crumbs.map(crumb => (
                  <span key={crumb.label} className="app-crumb">
                    <Link to={crumb.to} activeOptions={{exact: true}}>
                      {crumb.label}
                    </Link>
                    <span aria-hidden="true" className="app-crumb-sep">
                      /
                    </span>
                  </span>
                ))}
              </nav>
              <h1 className="app-title" ref={heading} tabIndex={-1}>
                {title}
              </h1>
            </div>
          ) : (
            <h1 className="app-title" ref={heading} tabIndex={-1}>
              {title}
            </h1>
          )}
          <div className="app-topbar-actions">
            {vela ? (
              <CommandSearch screens={searchScreens(groups, abilities)} />
            ) : (
              viewer && (
                <Menu
                  label={menuName([viewer.name])}
                  trigger={
                    <>
                      {signingOut ? <span className="spinner" aria-hidden="true" /> : <Avatar name={viewer.name ?? ''} size="sm" />}
                      <span className="app-viewer-name">{signingOut ? 'Signing out…' : viewer.name}</span>
                      <Icon name="chevron-down" size={16} />
                    </>
                  }
                  disabled={signingOut}
                  items={accountItems}
                />
              )
            )}
          </div>
        </header>
        <main className="app-content" id="main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

/** The sidebar's groups this visitor sees: each item gated by its ability and the board mode; empty groups dropped. */
function visibleGroups(me: ReturnType<typeof useMe>['data'], kind: string | undefined): NavGroup[] {
  const abilities = me?.abilities;
  return NAV_GROUPS.flatMap(group => {
    if (group.for === 'applicant' && kind !== 'applicant') return [];
    if (group.for === 'not-applicant' && kind === 'applicant') return [];
    const items = group.items.filter(
      item =>
        (!item.ability || abilities?.[item.ability]) &&
        (!item.anyAbility || item.anyAbility.some(ability => abilities?.[ability])) &&
        !(item.hideForAbility && abilities?.[item.hideForAbility]) && !(item.employer && me?.board.singleCompany)
    );
    return items.length ? [{...group, items}] : [];
  });
}

/**
 * The top bar's trail: the sidebar group, then the sidebar item when the screen is inside it
 * ("Board / Moderation / Review job"). The screen's own title is the `<h1>` after it.
 */
function crumbsFor(groups: NavGroup[], fullPath: string, title: string): {label: string; to: string}[] {
  const pathname = fullPath.replace(/^\/dashboard(?=\/|$)/, '') || '/';
  let best: {group: NavGroup; item: NavItem} | null = null;
  for (const group of groups)
    for (const item of group.items) {
      const hit = item.to === '/' ? pathname === '/' : pathname === item.to || pathname.startsWith(`${item.to}/`);
      if (hit && (!best || item.to.length > best.item.to.length)) best = {group, item};
    }
  if (!best) return [{label: 'Workspace', to: '/'}];
  const out = [{label: best.group.label, to: best.group.items[0]!.to}];
  if (best.item.label !== title && pathname !== best.item.to) out.push({label: best.item.label, to: best.item.to});
  return out;
}

// One `createRoute` per screen, with a LITERAL path (`<Link to>` is typed from
// them), a title, a loader over the screen's own queryOptions, a lazy screen.
const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  staticData: {title: 'Dashboard'},
  loader: async ({context: {queryClient}}) => {
    // `me` first: the screen branches on it (screens/overview.tsx), so the loader does too.
    const me = await queryClient.ensureQueryData(meQuery).catch(() => null);
    const can = me?.abilities;
    // A job seeker sees their own dashboard (applicants/ApplicantOverview.tsx): their profile and applications.
    if (me?.account?.kind === 'applicant') {
      return warm(queryClient.ensureQueryData(applicantProfileQuery), queryClient.ensureInfiniteQueryData(myApplicationsQuery));
    }
    // Board report readers see the admin dashboard (admin/Dashboard.tsx): only its two reads.
    if (can?.readBoardReports) return warm(queryClient.ensureQueryData(overviewQuery), queryClient.ensureQueryData(activityQuery('30d')));
    // Everyone else: the general overview's tiles, and the board panels it renders, as their `enabled` flags decide.
    await warm(
      queryClient.ensureQueryData(healthQuery),
      queryClient.ensureQueryData(twoFactorQuery),
      queryClient.ensureQueryData(siteQuery),
      ...(can?.manageUsers ? [queryClient.ensureQueryData(firstUsersQuery)] : []),
      ...(can?.readAudit ? [queryClient.ensureQueryData(firstAuditQuery)] : []),
      ...(can?.moderateJobs ? [queryClient.ensureInfiniteQueryData(moderationQuery)] : []),
      ...(me && !me.board.singleCompany ? [queryClient.ensureInfiniteQueryData(myJobsQuery)] : [])
    );
  },
  component: lazyRouteComponent(() => import('./screens/overview'), 'Overview'),
});
const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/account',
  staticData: {title: 'Your account'},
  // `?tab=security`: a link can open one section of the account screen.
  validateSearch: (search: Record<string, unknown>): {tab?: string} =>
    typeof search.tab === 'string' ? {tab: search.tab} : {},
  loader: ({context: {queryClient}}) =>
    warm(
      queryClient.ensureQueryData(meQuery),
      queryClient.ensureQueryData(twoFactorQuery),
      queryClient.ensureQueryData(sessionsQuery)
    ),
  component: lazyRouteComponent(() => import('./screens/account'), 'Account'),
});
const myApplicationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/my-applications',
  staticData: {title: 'My applications'},
  loader: async ({context: {queryClient}}) => {
    // The list only for a confirmed email, as the screen's `enabled` flag decides.
    const me = await queryClient.ensureQueryData(meQuery).catch(() => null);
    if (me?.viewer?.emailVerified) await warm(queryClient.ensureInfiniteQueryData(myApplicationsQuery));
  },
  component: lazyRouteComponent(() => import('./applicants/MyApplicationsScreen'), 'MyApplications'),
});
const profileRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/profile',
  staticData: {title: 'My profile'},
  loader: ({context: {queryClient}}) => warm(queryClient.ensureQueryData(applicantProfileQuery)),
  component: lazyRouteComponent(() => import('./applicants/ProfileScreen'), 'Profile'),
});
const welcomeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/welcome',
  staticData: {title: 'Welcome'},
  // `?as=applicant|company&next=/jobs/x/`: from the sign-up page (applicants/WelcomeScreen.tsx).
  validateSearch: welcomeSearch,
  loader: ({context: {queryClient}}) => warm(queryClient.ensureQueryData(meQuery)),
  component: lazyRouteComponent(() => import('./applicants/WelcomeScreen'), 'Welcome'),
});
const usersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/users',
  staticData: {title: 'Users'},
  loader: async ({context: {queryClient}}) => {
    // Role names for the badges, as the screen's `enabled` flag decides (role managers only).
    const [me] = await Promise.all([
      queryClient.ensureQueryData(meQuery).catch(() => null),
      warm(queryClient.ensureInfiniteQueryData(usersQuery({email: '', status: ''}))),
    ]);
    if (me?.abilities?.manageRoles) await warm(queryClient.ensureQueryData(rolesQuery));
  },
  component: lazyRouteComponent(() => import('./screens/users'), 'Users'),
});
const rolesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/roles',
  staticData: {title: 'Roles'},
  loader: ({context: {queryClient}}) =>
    warm(queryClient.ensureQueryData(rolesQuery), queryClient.ensureQueryData(permissionsQuery)),
  component: lazyRouteComponent(() => import('./screens/roles'), 'Roles'),
});
const activityRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/activity',
  staticData: {title: 'Activity'},
  loader: ({context: {queryClient}}) => warm(queryClient.ensureInfiniteQueryData(auditQuery)),
  component: lazyRouteComponent(() => import('./screens/activity'), 'Activity'),
});

// The UI kit on screen, for the owner and their agent. Dev only: the whole route (and its
// chunk) is left out of a build, because `import.meta.env.DEV` is `false` there.
const devRoutes = import.meta.env.DEV
  ? [
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/components',
        staticData: {title: 'Components'},
        component: lazyRouteComponent(() => import('./screens/components'), 'Components'),
      }),
    ]
  : [];

export const routeTree = rootRoute.addChildren([
  overviewRoute,
  accountRoute,
  myApplicationsRoute,
  profileRoute,
  welcomeRoute,
  ...employerRoutes,
  ...adminRoutes,
  usersRoute,
  rolesRoute,
  activityRoute,
  ...devRoutes,
]);
