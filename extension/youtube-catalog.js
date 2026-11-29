// Curated full episodes and YouTube collections. Playback and CC are rechecked when connecting.
const SHOWS = [
  { title: 'Gumball', source: 'https://www.youtube.com/@WorldOfGumballofficial/videos',
    search: 'The Amazing World of Gumball · Thế giới kỳ diệu của Gumball', episodes: [
    ['bUGudiyGMl4', 'The Bros', 665, true],
    ['Xo51xxocLPM', 'S04E16 · The Romantic', 701, true],
    ['sLLS4xUaoP8', 'The Disaster', 678, true],
    ['7RyDNBt6i5g', 'S05E07 · The Code', 710, true],
    ['ASu9-7ye0pA', 'S05E09 · The Slide', 701, true],
    ['oAtar9rlAOc', 'S06E31 · The Silence', 706, true]
  ] },
  { title: 'Family Guy', source: 'https://www.youtube.com/playlist?list=PLd3-CCCcbQeJ4A0MXjaOk3C_1ABIN3ICM',
    search: 'Gia đình Griffin', episodes: [] },
  { title: 'The Simpsons', source: 'https://www.youtube.com/playlist?list=PLd3-CCCcbQeLNarEq7P5dEDfJ-AuSDI20',
    search: 'Simpson Gia đình Simpsons', episodes: [
      ['Kptg06CI6Y4', 'S10E01 · Lard of the Dance', 1290, true]
    ] },
  { title: 'Adventure Time', source: 'https://www.youtube.com/playlist?list=PLCVuwQ1eXVCVIVf3gA7iszRrX9wM0A1-a',
    search: 'Giờ phiêu lưu', episodes: [
      ['E7SlRasrbVs', 'Power Animal', 718, true],
      ['fnCT7d7THpY', 'I Remember You', 712, true],
      ['tg7ovSctPX8', 'Hall of Egress', 699, true]
    ] },
  { title: 'Teen Titans Go!', source: 'https://www.youtube.com/playlist?list=PLCVuwQ1eXVCXBPQ4_PJhv7KD8tKsLT5sB',
    search: 'Teen Titan Biệt đội Thiếu niên Titan', episodes: [
      ['wDijjaMMPWA', '40%, 40%, 20%', 684, true]
    ] },
  { title: 'LEGO DREAMZzz', episodes: [
    ['7GckK8tYKO4', 'S02E20 · Never Forever', 1330],
    ['pwoGaHws6SI', 'S03E01 · Everything’s Changed', 1320]
  ] },
  { title: 'Murder Drones', episodes: [
    ['7z8DO1KhPFo', 'E02 · Heartbeat', 1048],
    ['djsJqNAGMuY', 'E03 · The Promening', 1137],
    ['EOqw86OGIB0', 'E07 · Mass Destruction', 1540],
    ['caR9ouipm8o', 'E08 · Absolute End', 1234]
  ] },
  { title: 'The Amazing Digital Circus', episodes: [
    ['HwAPLk_sQ3w', 'Pilot', 1545],
    ['4ofJpOEXrZs', 'E02 · Candy Carrier Chaos', 1514],
    ['mOvhHim78YA', 'E06 · They All Get Guns', 2033],
    ['oaOG1xOk7XY', 'E07 · Beach Episode', 1975],
    ['DMNlzf8PiEM', 'E08 · hjsakldfhl', 1910]
  ] },
  { title: 'Ramshackle', episodes: [['i1r2QqSpJ5o', 'Pilot', 919]] },
  { title: 'Knights of Guinevere', episodes: [['MCAdbUaMlAE', 'Pilot', 1588]] },
  { title: 'The Gaslight District', episodes: [['IC8KsZniulw', 'Pilot', 1615]] },
  { title: 'Lackadaisy', episodes: [['vffu6FG4YP4', 'Pilot', 1655]] },
  { title: 'Gameoverse', episodes: [['1jNk5tmjhpc', 'Pilot', 1946]] },
  { title: 'Our Planet', search: 'Hành tinh của chúng ta · Tài liệu', episodes: [['GfO-3Oir-qM', 'E01 · One Planet', 2967]] }
];

export const catalogSeries = SHOWS.map(show => show.title);
export const catalogSource = series => SHOWS.find(show => show.title === series)?.source || '';

function searchText(value) {
  return value.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replaceAll('đ', 'd');
}

export function catalogEpisodes({ series = '', search = '', min = 0, max = 60, saved = [] } = {}) {
  const terms = searchText(search.trim()).split(/\s+/);
  const userEpisodes = Array.isArray(saved) ? saved.filter(ep =>
    ep && typeof ep.id === 'string' && /^[\w-]{11}$/.test(ep.id) && typeof ep.title === 'string' && ep.title.trim() &&
    Number.isInteger(ep.seconds) && ep.seconds > 0
  ) : [];
  return SHOWS.filter(show => !series || show.title === series).flatMap(show => {
    const episodes = show.episodes.map(([id, title, seconds, englishCaptions]) =>
      ({ id, title, series: show.title, seconds, englishCaptions }));
    for (const ep of userEpisodes) {
      if (ep.series === show.title && !episodes.some(item => item.id === ep.id)) episodes.push(ep);
    }
    return episodes.filter(ep => {
      const minutes = Math.floor(ep.seconds / 60);
      const searchable = searchText([show.title, show.search, ep.title].join(' '));
      return minutes >= min && (max === 60 || minutes <= max) && terms.every(term => searchable.includes(term));
    });
  });
}
