let origin = ''

/** Remembers where the service lives, so relative request paths reach it from a desktop page. */
export const setServiceOrigin = (value: string): void => {
  origin = value.replace(/\/+$/, '')
}

/** Turns a service path into an address that works from any page origin. */
export const serviceUrl = (path: string): string => origin + path
