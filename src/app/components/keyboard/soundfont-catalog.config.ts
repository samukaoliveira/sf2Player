import { environment } from "src/environments/environment";

export interface SoundFontOpcao {
  nome: string;
  arquivo: string;
  categoria: string;
}

export interface SoundFontGrupo {
  categoria: string;
  opcoes: SoundFontOpcao[];
}

export function normalizarCategoriaSoundFont(categoria: string): string {
  const chave = categoria.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim().toLocaleLowerCase();
  const categorias: { [chave: string]: string } = {
    'pianos eletricos': 'Electric Pianos',
    'eps': 'Electric Pianos',
    'orgaos': 'Organs',
    'synths e leads': 'Leads',
    'baixos': 'Bass',
    'guitarras': 'Guitars',
    'claves e bells': 'Keys & Bells',
    'teclas': 'Keys & Bells',
    'sopros': 'Winds',
    'percussao': 'Drums',
    'fx e outros': 'FX',
    'bells': 'Keys & Bells'
  };
  return categorias[chave] || categoria.trim();
}

/**
 * Monta a URL de um SoundFont no Oracle Object Storage.
 * O soundfontBaseUrl deve apontar para o caminho base
 * dos objetos SF2 disponibilizados pela PAR.
 */
function soundfontUrl(arquivo: string): string {
  const baseUrl = environment.soundfontBaseUrl.replace(/\/+$/, "");
  return `${baseUrl}/${arquivo.split("/").map(encodeURIComponent).join("/")}`;
}

export const SOUNDFONT_CATALOGO: SoundFontOpcao[] = [
  { nome: "Dope Bass 1", arquivo: soundfontUrl("Banco de Bass/Dope Bass 1.sf2"), categoria: "Bass" },
  { nome: "Dope Bass 2", arquivo: soundfontUrl("Banco de Bass/Dope Bass 2.sf2"), categoria: "Bass" },
  { nome: "Dope Bass Hit", arquivo: soundfontUrl("Banco de Bass/Dope Bass Hit.sf2"), categoria: "Bass" },
  { nome: "Fletless 4", arquivo: soundfontUrl("Banco de Bass/Fletless 4.sf2"), categoria: "Bass" },
  { nome: "Low Dance", arquivo: soundfontUrl("Banco de Bass/Low Dance.sf2"), categoria: "Bass" },
  { nome: "Street Bass", arquivo: soundfontUrl("Banco de Bass/Street Bass.sf2"), categoria: "Bass" },
  { nome: "Upright Bass", arquivo: soundfontUrl("Banco de Bass/Upright Bass.sf2"), categoria: "Bass" },
  { nome: "CPL910", arquivo: soundfontUrl("Banco de EP's/CPL910.sf2"), categoria: "Electric Pianos" },
  { nome: "Custom Libre FM EP", arquivo: soundfontUrl("Banco de EP's/Custom_Libre_FM_EP.sf2"), categoria: "Electric Pianos" },
  { nome: "CustomDXEP", arquivo: soundfontUrl("Banco de EP's/CustomDXEP.sf2"), categoria: "Electric Pianos" },
  { nome: "DX7 E Piano 1", arquivo: soundfontUrl("Banco de EP's/DX7_E_Piano_1.sf2"), categoria: "Electric Pianos" },
  { nome: "DX7 Wurly", arquivo: soundfontUrl("Banco de EP's/DX7_Wurly.sf2"), categoria: "Electric Pianos" },
  { nome: "Fantasia 2", arquivo: soundfontUrl("Banco de EP's/Fantasia_2.sf2"), categoria: "Electric Pianos" },
  { nome: "Fantasy Piano", arquivo: soundfontUrl("Banco de EP's/Fantasy_Piano.sf2"), categoria: "Electric Pianos" },
  { nome: "FMEP Layers 2x", arquivo: soundfontUrl("Banco de EP's/FMEP_Layers_2x.sf2"), categoria: "Electric Pianos" },
  { nome: "MIDIGrand 2", arquivo: soundfontUrl("Banco de EP's/MIDIGrand_2.sf2"), categoria: "Electric Pianos" },
  { nome: "Montage DX7", arquivo: soundfontUrl("Banco de EP's/Montage_DX7.sf2"), categoria: "Electric Pianos" },
  { nome: "Montage EP", arquivo: soundfontUrl("Banco de EP's/Montage_EP.sf2"), categoria: "Electric Pianos" },
  { nome: "Montage Rhodes", arquivo: soundfontUrl("Banco de EP's/Montage_Rhodes.sf2"), categoria: "Electric Pianos" },
  { nome: "Rhodes VS Extreme", arquivo: soundfontUrl("Banco de EP's/Rhodes_VS_Extreme.sf2"), categoria: "Electric Pianos" },
  { nome: "Tyros EP1", arquivo: soundfontUrl("Banco de EP's/Tyros_EP1.sf2"), categoria: "Electric Pianos" },
  { nome: "Tyros EP2", arquivo: soundfontUrl("Banco de EP's/Tyros_EP2.sf2"), categoria: "Electric Pianos" },
  { nome: "VL1 Wurli", arquivo: soundfontUrl("Banco de EP's/VL1_Wurli.sf2"), categoria: "Electric Pianos" },
  { nome: "Dance Hits", arquivo: soundfontUrl("Banco de FX/Dance Hits.sf2"), categoria: "FX" },
  { nome: "FX Hits", arquivo: soundfontUrl("Banco de FX/FX Hits.sf2"), categoria: "FX" },
  { nome: "GTR Riffs", arquivo: soundfontUrl("Banco de FX/GTR Riffs.sf2"), categoria: "FX" },
  { nome: "Montage Atmosphere", arquivo: soundfontUrl("Banco de FX/Montage_Atmosphere.sf2"), categoria: "FX" },
  { nome: "Montage Brightness", arquivo: soundfontUrl("Banco de FX/Montage_Brightness.sf2"), categoria: "FX" },
  { nome: "Montage Cristal", arquivo: soundfontUrl("Banco de FX/Montage_Cristal.sf2"), categoria: "FX" },
  { nome: "Montage Echo Drops", arquivo: soundfontUrl("Banco de FX/Montage_Echo_Drops.sf2"), categoria: "FX" },
  { nome: "Montage Goblin", arquivo: soundfontUrl("Banco de FX/Montage_Goblin.sf2"), categoria: "FX" },
  { nome: "Montage Ice Rain", arquivo: soundfontUrl("Banco de FX/Montage_Ice_Rain.sf2"), categoria: "FX" },
  { nome: "Montage Soundtrack", arquivo: soundfontUrl("Banco de FX/Montage_Soundtrack.sf2"), categoria: "FX" },
  { nome: "Montage Star Theme", arquivo: soundfontUrl("Banco de FX/Montage_Star_Theme.sf2"), categoria: "FX" },
  { nome: "Roland U20", arquivo: soundfontUrl("Roland_U20.sf2"), categoria: "FX" },
  { nome: "VPI Soundtrack", arquivo: soundfontUrl("Banco de FX/VPI Soundtrack.sf2"), categoria: "FX" },
  { nome: "bells", arquivo: soundfontUrl("Banco de Bells/bells.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Celesta", arquivo: soundfontUrl("Banco de Bells/Montage_Celesta.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Clavinet", arquivo: soundfontUrl("Banco de Bells/Montage_Clavinet.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Dulcimer", arquivo: soundfontUrl("Banco de Bells/Montage_Dulcimer.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Glockenspiel", arquivo: soundfontUrl("Banco de Bells/Montage_Glockenspiel.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Haspichord", arquivo: soundfontUrl("Banco de Bells/Montage_Haspichord.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Marimba", arquivo: soundfontUrl("Banco de Bells/Montage_Marimba.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Music Box", arquivo: soundfontUrl("Banco de Bells/Montage_Music_Box.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Tubular Bells", arquivo: soundfontUrl("Banco de Bells/Montage_Tubular_Bells.sf2"), categoria: "Keys & Bells" },
  { nome: "Montage Xilophone", arquivo: soundfontUrl("Banco de Bells/Montage_Xilophone.sf2"), categoria: "Keys & Bells" },
  { nome: "Buzzy Synth 2", arquivo: soundfontUrl("Banco de Leads/Buzzy Synth 2.sf2"), categoria: "Leads" },
  { nome: "Dance Synth 11", arquivo: soundfontUrl("Banco de Leads/Dance Synth 11.sf2"), categoria: "Leads" },
  { nome: "Dance Synth 15", arquivo: soundfontUrl("Banco de Leads/Dance Synth 15.sf2"), categoria: "Leads" },
  { nome: "Dance Synth 17", arquivo: soundfontUrl("Banco de Leads/Dance Synth 17.sf2"), categoria: "Leads" },
  { nome: "Dance Synth 3", arquivo: soundfontUrl("Banco de Leads/Dance Synth 3.sf2"), categoria: "Leads" },
  { nome: "Dance Synth 5", arquivo: soundfontUrl("Banco de Leads/Dance Synth 5.sf2"), categoria: "Leads" },
  { nome: "Dance Synth 6", arquivo: soundfontUrl("Banco de Leads/Dance Synth 6.sf2"), categoria: "Leads" },
  { nome: "Electrom", arquivo: soundfontUrl("Banco de Leads/Electrom.sf2"), categoria: "Leads" },
  { nome: "General Leads", arquivo: soundfontUrl("Banco de Leads/General_Leads.sf2"), categoria: "Leads" },
  { nome: "JP8 Pulse Tremolo", arquivo: soundfontUrl("Banco de Leads/JP8 Pulse Tremolo.sf2"), categoria: "Leads" },
  { nome: "Monster Hit", arquivo: soundfontUrl("Banco de Leads/Monster Hit.sf2"), categoria: "Leads" },
  { nome: "P5 Brass", arquivo: soundfontUrl("Banco de Leads/P5 Brass.sf2"), categoria: "Leads" },
  { nome: "Saw Wave", arquivo: soundfontUrl("Banco de Leads/Saw Wave.sf2"), categoria: "Leads" },
  { nome: "Sine Wave", arquivo: soundfontUrl("Banco de Leads/Sine Wave.sf2"), categoria: "Leads" },
  { nome: "Worm Lead 2", arquivo: soundfontUrl("Banco de Leads/Worm Lead 2.sf2"), categoria: "Leads" },
  { nome: "Worm Lead 4", arquivo: soundfontUrl("Banco de Leads/Worm Lead 4.sf2"), categoria: "Leads" },
  { nome: "Zippy Lead", arquivo: soundfontUrl("Banco de Leads/Zippy Lead.sf2"), categoria: "Leads" },
  { nome: "B3 Slow Leslie", arquivo: soundfontUrl("Banco de Orgaos/B3_Slow_Leslie.sf2"), categoria: "Organs" },
  { nome: "CMI Organ Breath", arquivo: soundfontUrl("Banco de Orgaos/CMI Organ Breath.sf2"), categoria: "Organs" },
  { nome: "DX Organ", arquivo: soundfontUrl("Banco de Orgaos/DX Organ.sf2"), categoria: "Organs" },
  { nome: "Montage Acordion", arquivo: soundfontUrl("Banco de Orgaos/Montage_Acordion.sf2"), categoria: "Organs" },
  { nome: "Montage Bandoneon", arquivo: soundfontUrl("Banco de Orgaos/Montage_Bandoneon.sf2"), categoria: "Organs" },
  { nome: "Montage Church", arquivo: soundfontUrl("Banco de Orgaos/Montage_Church.sf2"), categoria: "Organs" },
  { nome: "Montage Drawbar", arquivo: soundfontUrl("Banco de Orgaos/Montage_Drawbar.sf2"), categoria: "Organs" },
  { nome: "Montage Harmonica", arquivo: soundfontUrl("Banco de Orgaos/Montage_Harmonica.sf2"), categoria: "Organs" },
  { nome: "Montage Reed", arquivo: soundfontUrl("Banco de Orgaos/Montage_Reed.sf2"), categoria: "Organs" },
  { nome: "Montage Soul", arquivo: soundfontUrl("Banco de Orgaos/Montage_Soul.sf2"), categoria: "Organs" },
  { nome: "Tone Organ", arquivo: soundfontUrl("Banco de Orgaos/Tone Organ.sf2"), categoria: "Organs" },
  { nome: "Tr B3 Hammond 1", arquivo: soundfontUrl("Banco de Orgaos/Tr_B3_Hammond_1.sf2"), categoria: "Organs" },
  { nome: "Tr B3 Hammond 4", arquivo: soundfontUrl("Banco de Orgaos/Tr_B3_Hammond_4.sf2"), categoria: "Organs" },
  { nome: "Tr B3 Hammond 5", arquivo: soundfontUrl("Banco de Orgaos/Tr_B3_Hammond_5.sf2"), categoria: "Organs" },
  { nome: "Tyros Accordeon", arquivo: soundfontUrl("Banco de Orgaos/Tyros_Accordeon.sf2"), categoria: "Organs" },
  { nome: "JP6 Pad Soft", arquivo: soundfontUrl("Banco de Pads/JP6 Pad Soft.sf2"), categoria: "Pads" },
  { nome: "MightyVox Pad", arquivo: soundfontUrl("Banco de Pads/MightyVox Pad.sf2"), categoria: "Pads" },
  { nome: "MightyVox Universe", arquivo: soundfontUrl("Banco de Pads/MightyVox Universe.sf2"), categoria: "Pads" },
  { nome: "Montage Bowed", arquivo: soundfontUrl("Banco de Pads/Montage_Bowed.sf2"), categoria: "Pads" },
  { nome: "Montage fantasia", arquivo: soundfontUrl("Banco de Pads/Montage_fantasia.sf2"), categoria: "Pads" },
  { nome: "Montage Halo", arquivo: soundfontUrl("Banco de Pads/Montage_Halo.sf2"), categoria: "Pads" },
  { nome: "Montage Metal", arquivo: soundfontUrl("Banco de Pads/Montage_Metal.sf2"), categoria: "Pads" },
  { nome: "Montage Polysynth", arquivo: soundfontUrl("Banco de Pads/Montage_Polysynth.sf2"), categoria: "Pads" },
  { nome: "Montage Space Voice", arquivo: soundfontUrl("Banco de Pads/Montage_Space_Voice.sf2"), categoria: "Pads" },
  { nome: "Montage Sweep", arquivo: soundfontUrl("Banco de Pads/Montage_Sweep.sf2"), categoria: "Pads" },
  { nome: "Montage Warm", arquivo: soundfontUrl("Banco de Pads/Montage_Warm.sf2"), categoria: "Pads" },
  { nome: "Snocorium", arquivo: soundfontUrl("Banco de Pads/Snocorium.sf2"), categoria: "Pads" },
  { nome: "StringVox Pad", arquivo: soundfontUrl("Banco de Pads/StringVox Pad.sf2"), categoria: "Pads" },
  { nome: "Universe", arquivo: soundfontUrl("Banco de Pads/Universe.sf2"), categoria: "Pads" },
  { nome: "Universe Choir", arquivo: soundfontUrl("Banco de Pads/Universe Choir.sf2"), categoria: "Pads" },
  { nome: "Bosendorfer", arquivo: soundfontUrl("Banco de Pianos/Bosendorfer.sf2"), categoria: "Pianos" },
  { nome: "Grand Upright N", arquivo: soundfontUrl("Banco de Pianos/Grand_Upright__N.sf2"), categoria: "Pianos" },
  { nome: "k-pc88", arquivo: soundfontUrl("Banco de Pianos/k-pc88.sf2"), categoria: "Pianos" },
  { nome: "Nord Imperial Grand", arquivo: soundfontUrl("Banco de Pianos/Nord Imperial Grand.sf2"), categoria: "Pianos" },
  { nome: "Nord Romantic Grand", arquivo: soundfontUrl("Banco de Pianos/Nord Romantic Grand.sf2"), categoria: "Pianos" },
  { nome: "Nord Stage 2", arquivo: soundfontUrl("Banco de Pianos/Nord Stage 2.sf2"), categoria: "Pianos" },
  { nome: "RoyalGrand3D", arquivo: soundfontUrl("Banco de Pianos/RoyalGrand3D.sf2"), categoria: "Pianos" },
  { nome: "0B4 Strings", arquivo: soundfontUrl("Banco de Strings/0B4 Strings.sf2"), categoria: "Strings" },
  { nome: "0B4 Strings Sweep", arquivo: soundfontUrl("Banco de Strings/0B4 Strings Sweep.sf2"), categoria: "Strings" },
  { nome: "CZ Synth Strings", arquivo: soundfontUrl("Banco de Strings/CZ Synth Strings.sf2"), categoria: "Strings" },
  { nome: "D50 String Attack", arquivo: soundfontUrl("Banco de Strings/D50 String Attack.sf2"), categoria: "Strings" },
  { nome: "D50 String Pad", arquivo: soundfontUrl("Banco de Strings/D50 String Pad.sf2"), categoria: "Strings" },
  { nome: "Korg iS50 Arp", arquivo: soundfontUrl("Banco de Strings/Korg_iS50_Arp.sf2"), categoria: "Strings" },
  { nome: "Montage Cello", arquivo: soundfontUrl("Banco de Strings/Montage_Cello.sf2"), categoria: "Strings" },
  { nome: "Montage Choir A", arquivo: soundfontUrl("Banco de Strings/Montage_Choir_A.sf2"), categoria: "Strings" },
  { nome: "Montage Choir O", arquivo: soundfontUrl("Banco de Strings/Montage_Choir_O.sf2"), categoria: "Strings" },
  { nome: "Montage Contrabass", arquivo: soundfontUrl("Banco de Strings/Montage_Contrabass.sf2"), categoria: "Strings" },
  { nome: "Montage Harp", arquivo: soundfontUrl("Banco de Strings/Montage_Harp.sf2"), categoria: "Strings" },
  { nome: "Montage Pizicatto", arquivo: soundfontUrl("Banco de Strings/Montage_Pizicatto.sf2"), categoria: "Strings" },
  { nome: "Montage Section", arquivo: soundfontUrl("Banco de Strings/Montage_Section.sf2"), categoria: "Strings" },
  { nome: "Montage Slow", arquivo: soundfontUrl("Banco de Strings/Montage_Slow.sf2"), categoria: "Strings" },
  { nome: "Montage Synth1", arquivo: soundfontUrl("Banco de Strings/Montage_Synth1.sf2"), categoria: "Strings" },
  { nome: "Montage Synth2", arquivo: soundfontUrl("Banco de Strings/Montage_Synth2.sf2"), categoria: "Strings" },
  { nome: "Montage Timpany", arquivo: soundfontUrl("Banco de Strings/Montage_Timpany.sf2"), categoria: "Strings" },
  { nome: "Montage Tremolo", arquivo: soundfontUrl("Banco de Strings/Montage_Tremolo.sf2"), categoria: "Strings" },
  { nome: "Montage Viola", arquivo: soundfontUrl("Banco de Strings/Montage_Viola.sf2"), categoria: "Strings" },
  { nome: "Montage Violin", arquivo: soundfontUrl("Banco de Strings/Montage_Violin.sf2"), categoria: "Strings" },
  { nome: "Montage Voice", arquivo: soundfontUrl("Banco de Strings/Montage_Voice.sf2"), categoria: "Strings" },
  { nome: "Polisynth Flanger", arquivo: soundfontUrl("Banco de Strings/Polisynth Flanger.sf2"), categoria: "Strings" },
  { nome: "String Section 2", arquivo: soundfontUrl("Banco de Strings/String Section 2.sf2"), categoria: "Strings" },
  { nome: "SynthEsemble", arquivo: soundfontUrl("Banco de Strings/SynthEsemble.sf2"), categoria: "Strings" },
  { nome: "BoilerRoom", arquivo: soundfontUrl("Banco de Voices/BoilerRoom.sf2"), categoria: "Voices" },
  { nome: "Choir Aah", arquivo: soundfontUrl("Banco de Voices/Choir Aah.sf2"), categoria: "Voices" },
  { nome: "Monster Voices", arquivo: soundfontUrl("Banco de Voices/Monster Voices.sf2"), categoria: "Voices" },
  { nome: "Oow", arquivo: soundfontUrl("Banco de Voices/Oow.sf2"), categoria: "Voices" },
  { nome: "Stratches", arquivo: soundfontUrl("Banco de Voices/Stratches.sf2"), categoria: "Voices" },
  { nome: "Synth Vox", arquivo: soundfontUrl("Banco de Voices/Synth Vox.sf2"), categoria: "Voices" }
];
