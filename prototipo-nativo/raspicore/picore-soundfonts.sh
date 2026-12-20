# Shared by the offline image builder and the existing USB installer.
mapfile -d '' SF2_FILES < <(
    find "$SOUNDFONTS_DIR" -mindepth 1 \
        \( -path "$SOUNDFONTS_DIR/Banco de *" -o -path "$SOUNDFONTS_DIR/Roland_U20.sf2" \) \
        -type f -iname '*.sf2' -printf '%P\0' | sort -z
)
SF2_FILES+=(
    'Pianos/k-pc88.sf2'
    'Pads/General_Montage_Pads_Warm.sf2'
    'Strings e Brass/General_Montage_Strings_Section.sf2'
    'Organs/General_Montage_Organs_Drawbar.sf2'
    'Synths/General_Montage_Leads.sf2'
)
