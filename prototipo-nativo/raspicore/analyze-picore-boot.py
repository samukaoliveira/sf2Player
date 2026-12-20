#!/usr/bin/env python3
"""Show the last piCore session using the kernel's monotonic uptime."""
from pathlib import Path
import argparse
import re

parser = argparse.ArgumentParser(description="Mostra os tempos do último boot do SamNat no piCore.")
parser.add_argument("path", nargs="?", type=Path, help="startup.log ou pasta da partição TCE montada")
args = parser.parse_args()
relative = Path("tce/samnat-synth-data/logs/startup.log")
log = args.path
if log is None:
    candidates = list(Path("/media").glob(f"*/*/{relative}"))
    if len(candidates) != 1:
        parser.error("Informe o caminho de startup.log ou o ponto de montagem do piCore.")
    log = candidates[0]
elif log.is_dir():
    log = log / relative
if not log.is_file():
    parser.error(f"Não encontrei {log}. Confira a montagem e o início da extensão SamNatSynth.")
events = []
for line in log.read_text(errors="replace").splitlines():
    match = re.search(r"\[boot \+(\d+(?:\.\d+)?)s\] (.+)", line)
    if not match:
        continue
    instant, stage = match.groups()
    if stage.startswith("extensão SamNat iniciando"):
        events.clear()
    events.append((float(instant), stage))
if not events:
    parser.error("Nenhuma marca de boot encontrada.")
# rcS/tc-config are copied into the log after the launcher. Audio runs in parallel.
events.sort(key=lambda event: event[0])
print(log)
print("  Linux   Intervalo   Etapa")
previous = 0
released = False
for instant, stage in events:
    if released and "primeira nota MIDI" not in stage:
        continue
    if released:
        print(f"{instant:7.2f}s       —     {stage}")
        break
    print(f"{instant:7.2f}s  +{instant - previous:6.2f}s    {stage}")
    previous = instant
    released = "interface liberada" in stage
if not released:
    print("O log não registra a liberação da interface. Confira a última etapa e o audio-worker.log.")
print("Tempos desde o início do Linux. O firmware e a espera pela primeira tecla ficam fora do cálculo.")
