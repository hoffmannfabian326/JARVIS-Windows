param([string]$Culture = "de-DE", [int]$Seconds = 12)

Add-Type -AssemblyName System.Speech

# Node liest die Ausgabe als UTF-8. Windows PowerShell 5.1 wuerde sonst die
# OEM-Codepage schreiben und Umlaute in erkannten Saetzen verstuemmeln.
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

$seconds = [Math]::Min(25, [Math]::Max(4, $Seconds))
$engine = $null

if ($Culture) {
  try {
    $cultureInfo = [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine -ArgumentList $cultureInfo
  } catch {
    $engine = $null
  }
}

if ($null -eq $engine) {
  $installed = @()
  try {
    $installed = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() |
      ForEach-Object { $_.Culture.Name })
  } catch {
    $installed = @()
  }
  $hint = "Die Windows-Spracherkennung (de-DE) ist nicht installiert. Installiere das deutsche Sprachpaket in den Windows-Einstellungen oder nutze die lokale Spracherkennung."
  if ($installed.Count -gt 0) {
    $hint = $hint + " Installierte Sprachen: " + ($installed -join ", ") + "."
  }
  $payload = @{ ok = $false; error = $hint }
  $payload | ConvertTo-Json -Compress
  exit 0
}

try {
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $engine.SetInputToDefaultAudioDevice()
  # Nach einer kurzen Pause weiterhoeren, statt den Satz abzuschneiden.
  $engine.EndSilenceTimeout = [TimeSpan]::FromSeconds(0.9)
  $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromSeconds(1.2)

  # Erst jetzt nimmt SAPI wirklich auf. Die Oberflaeche wartet auf diese
  # Zeile, bevor sie "Ich hoere" anzeigt, damit keine ersten Woerter fehlen.
  [Console]::WriteLine('{"ready":true}')
  [Console]::Out.Flush()

  $deadline = (Get-Date).AddSeconds($seconds)
  $parts = @()
  $first = $true

  while ((Get-Date) -lt $deadline) {
    $remaining = ($deadline - (Get-Date)).TotalSeconds
    if ($remaining -lt 0.5) { break }
    $wait = if ($first) { $remaining } else { [Math]::Min(1.2, $remaining) }
    $result = $engine.Recognize([TimeSpan]::FromSeconds($wait))
    if ($null -ne $result -and $result.Text) {
      $parts += $result.Text
      $first = $false
    } elseif (-not $first) {
      break
    }
  }

  if ($parts.Count -gt 0) {
    $payload = @{ ok = $true; text = ($parts -join " ") }
  } else {
    $payload = @{ ok = $false; error = "no-speech" }
  }
} catch {
  $message = $_.Exception.Message -replace '"', "'"
  $payload = @{ ok = $false; error = $message }
} finally {
  if ($null -ne $engine) { $engine.Dispose() }
}

$payload | ConvertTo-Json -Compress
