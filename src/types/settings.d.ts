import {
  AutoplaySpeed,
  EmailSecurity,
  NewsletterFrequency,
  NewsletterSection,
  RewindStoryId,
} from '@/utils/constants'

export type SettingsFormInitialState<T> = {
  message: string
  status: string
  fields: T
  // Where a save during the setup continues to
  nextPage?: string
}

export type StatisticsSource = 'tautulli' | 'tracearr'

// Tautulli only tracks Plex. With Tracearr, it's the type of the chosen server.
export type MediaServerType = 'plex' | 'jellyfin'

export type ConnectionSettings = {
  statisticsSource: StatisticsSource
  tautulliUrl: string
  tautulliApiKey: string
  tracearrUrl: string
  tracearrApiKey: string
  tracearrServerId: string
  // Other servers Tracearr tracks, of either type, whose plays count with the
  // chosen one's. Users, libraries and links stay the chosen server's.
  tracearrOtherServerIds: string[]
  seerrUrl?: string
  seerrApiKey?: string
  // Where people open Seerr, for links, when Rewindarr reaches it at another
  // address, such as a Docker hostname. Empty uses seerrUrl.
  seerrPublicUrl: string
  mediaServerType: MediaServerType
  // For links that open an item in the server, and Jellyfin's for signing in.
  // Each server keeps its own, like the statistics sources.
  plexUrl: string
  jellyfinUrl: string
  // Like seerrPublicUrl. Plex's links go through app.plex.tv, so it has none.
  jellyfinPublicUrl: string
  // Optional, lets Rewind play theme songs from the Plex library
  plexToken?: string
  // Optional, lets Rewind play theme songs and videos from Jellyfin
  jellyfinApiKey?: string
  complete: boolean
}

// What the Test buttons in the connection settings check
export type TestedService = 'tautulli' | 'tracearr' | 'mediaServer' | 'seerr'

export type ConnectionTestResult = {
  status: 'success' | 'error'
  message: string
}

export type ExternalLink =
  | 'imdb'
  | 'tmdb'
  | 'tvdb'
  | 'rottenTomatoes'
  | 'letterboxd'
  | 'trakt'

// The title in the media server and in Seerr, which its poster opens either
// way, and Seerr's link only where it has something to say, such as a
// request's status
export type ServerLink = 'mediaServer' | 'seerr' | 'seerrStatus'

export type TitleLink = ServerLink | ExternalLink

export type GeneralSettings = {
  serverName: string
  activeLibraries: string[]
  excludedUsers: string[]
  isPostersTmdbOnly: boolean
  activeExternalLinks: TitleLink[]
  // Shown for each title and user in the dashboard and Rewind lists
  activeItemStatistics: ItemStatistics
  // How far into an item, in percent, a play has to get to count as one
  minPlayPercent: number
  googleAnalyticsId: string
  isOutsideAccess: boolean
  isAnonymized: boolean
  complete: boolean
}

// A track the admin uploaded, kept in the config directory
export type RewindMusic = {
  name: string
  type: string
  size: number
  // When it was uploaded, which also tells browsers a new track isn't cached
  updatedAt: number
}

export type RewindSettings = {
  isActive: boolean
  isAdminOnly: boolean
  // Hidden rather than shown, so a story added later shows without a save
  hiddenStories: RewindStoryId[]
  // The theme songs of the viewer's top show, top movie and binged show, and
  // their top track, play during their stories
  isThemeMusicActive: boolean
  // Words that put a theme last
  themeAvoidedWords: string[]
  music: RewindMusic | null
  isSnowActive: boolean
  // Whether the stories move on by themselves until the viewer pauses them.
  // A viewer's own choice, kept in their browser, comes first.
  isAutoplayActive: boolean
  autoplaySpeed: AutoplaySpeed
  period: RewindPeriodType
  // MM-DD, when each calendar year's edition comes out. A date before July is
  // in the year after.
  releaseDate: string
  // Emails every user with an address an invite on the release day, apart
  // from the ones in the email settings' inviteUnsubscribed
  isReleaseEmailActive: boolean
  // Only used by the specific year
  year?: number
  // Only used by the custom period
  startDate?: string
  // Raised to reset the share links, so the ones shared before stop working
  shareVersion: number
  // Whether the share links, the emailed ones too, ask a visitor to sign in
  // first, in place of opening for anyone who has one
  isShareLoginRequired: boolean
  complete: boolean
}

// What a Rewind covers: each calendar year's edition, the 365 days up to now,
// one calendar year, or from the start date up to now
export type RewindPeriodType =
  | 'calendarYear'
  | 'pastYear'
  | 'specificYear'
  | 'custom'

export type ItemStatistics = (
  | 'year'
  | 'tmdbRating'
  | 'imdbRating'
  | 'rottenTomatoesRating'
  | 'rottenTomatoesAudienceRating'
  | 'duration'
  | 'plays'
  | 'users'
  | 'requests'
  | 'requestsWatched'
)[]
export type DashboardTotalStatistics = (
  | 'size'
  | 'duration'
  | 'count'
  | 'requests'
)[]

// Signed-in users see only their own stats, streams or plays, and admins too when
// it's on for them
type OwnOnlySettings = {
  isOwnOnly: boolean
  isOwnOnlyForAdmin: boolean
}

export type DashboardSettings = OwnOnlySettings & {
  isActive: boolean
  isAdminOnly: boolean
  isUsersPageActive: boolean
  activeTotalStatistics: DashboardTotalStatistics
  customPeriod: string
  startDate: string
  complete: boolean
}

export type ActivitySettings = OwnOnlySettings & {
  isActive: boolean
  isAdminOnly: boolean
  complete: boolean
}

export type HistorySettings = OwnOnlySettings & {
  isActive: boolean
  isAdminOnly: boolean
  complete: boolean
}

// The mail server, each user's address and the newsletter. Not part of the
// setup, so it's complete from the start.
export type EmailSettings = {
  smtpHost: string
  smtpPort: number
  smtpSecurity: EmailSecurity
  smtpUser: string
  smtpPassword: string
  fromAddress: string
  fromName: string
  // Where the links and images in the emails lead, as their readers can't
  // use the address the admin opened the settings from
  appUrl: string
  // The emails are written in one language, as users choose theirs in their
  // browser
  locale: string
  // Addresses the admin set, by user ID, which come before the ones the
  // statistics source and Seerr have
  addresses: Record<string, string>
  // Users who don't get the newsletter, by user ID
  unsubscribed: string[]
  // Users who don't get the Rewind invites on the release day, by user ID
  inviteUnsubscribed: string[]
  isNewsletterActive: boolean
  newsletterFrequency: NewsletterFrequency
  // A weekly one's day, where 0 is Sunday
  newsletterWeekday: number
  // A monthly or quarterly one's day of the month, up to the 28th
  newsletterMonthDay: number
  // In the server's time zone
  newsletterHour: number
  newsletterSections: NewsletterSection[]
  complete: boolean
}

export type Settings = {
  connection: ConnectionSettings
  general: GeneralSettings
  rewind: RewindSettings
  dashboard: DashboardSettings
  activity: ActivitySettings
  history: HistorySettings
  email: EmailSettings
  setupComplete: boolean
}

// What may be sent to the browser: no API keys, internal URLs or excluded users.
export type PublicConnectionSettings = Pick<
  ConnectionSettings,
  'statisticsSource' | 'mediaServerType' | 'complete'
> & {
  // For links: Seerr's public URL, or its URL when it has none
  seerrUrl: string
  isSeerrActive: boolean
}

export type PublicGeneralSettings = Omit<GeneralSettings, 'excludedUsers'>

// The email settings hold users' addresses, so only their own page gets them
export type PublicSettings = Omit<
  Settings,
  'connection' | 'general' | 'email'
> & {
  connection: PublicConnectionSettings
  general: PublicGeneralSettings
}
