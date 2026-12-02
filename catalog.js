// The eight user-selected originals, in the requested practice order.
// The original copies are preserved. 闭合 uses a decoded playback copy because
// the first AAC packet of the original cannot play in Chrome.
export const exercises = [
  {
    id: 'closed',
    name: '闭合',
    audioName: '闭合男伴奏.m4a',
    audioUrl: './tracks/01-closed-playback.wav',
    duration: 76.48,
  },
  {
    id: 'register',
    name: '真假声',
    audioName: '真假声转换 男声伴奏版.mp3',
    audioUrl: './tracks/02-register.mp3',
    duration: 40.751,
  },
  {
    id: 'pharyngeal',
    name: '咽喉音',
    audioName: '咽音练习 男生伴奏版.mp3',
    audioUrl: './tracks/03-pharyngeal.mp3',
    duration: 67.631,
  },
  {
    id: 'weak-mix',
    name: '弱混',
    audioName: '男生弱混声 伴奏版.mp3',
    audioUrl: './tracks/04-weak-mix.mp3',
    duration: 79.438333,
  },
  {
    id: 'bor',
    name: 'bor强混',
    audioName: 'bor音练习曲男生.wav',
    audioUrl: './tracks/05-bor.wav',
    duration: 63.216327,
  },
  {
    id: 'ballad',
    name: '气混声（抒情歌曲）',
    audioName: '抒情歌曲男声模板.mp3',
    audioUrl: './tracks/06-ballad.mp3',
    duration: 216.6272,
  },
  {
    id: 'rnb',
    name: 'R&B歌曲',
    audioName: 'R&B人声（男版）.wav',
    audioUrl: './tracks/07-rnb.wav',
    duration: 197.590204,
  },
  {
    id: 'groove',
    name: '律动练习曲',
    audioName: '男声版律动练声曲1..mp3',
    audioUrl: './tracks/08-groove.mp3',
    duration: 216.058775,
  },
];
