import Platform from './platform.js'

export default (api) => {
  api.registerPlatform('homebridge-ewelink-local', 'eWeLinkLocal', Platform)
}
