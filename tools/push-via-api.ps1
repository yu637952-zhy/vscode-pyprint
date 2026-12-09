<#
.SYNOPSIS
    Push local HEAD to a GitHub branch through the REST API.

.DESCRIPTION
    For networks where github.com:443 is blocked (RST) but api.github.com is
    reachable. Uploads blobs, creates a tree and a commit, then updates the ref.
    The commit is rebuilt with the same author/committer/date/message as the
    local HEAD, so if the resulting SHA matches, the local origin/<branch>
    tracking ref is updated as well.

    A brand new repository cannot use the Git Data API (HTTP 409 "Git
    Repository is empty"), so a placeholder commit is created through the
    Contents API first and then replaced by the real root commit.

.EXAMPLE
    .\tools\push-via-api.ps1
    .\tools\push-via-api.ps1 -Repo owner/name -Branch main
#>
param(
    [string]$Repo = "yu637952-zhy/vscode-pyprint",
    [string]$Branch = "main"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$head = (git -C $root rev-parse HEAD).Trim()
$files = @(git -C $root ls-files)

function Invoke-Api {
    param([string]$Method, [string]$Path, [string]$Body)
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $raw = $Body | gh api --method $Method $Path --input - 2>$null
        if ($LASTEXITCODE -ne 0) {
            return $null
        }
        return ($raw | ConvertFrom-Json)
    } catch {
        return $null
    } finally {
        $ErrorActionPreference = $previousEap
    }
}

# Read the blob exactly as git stored it (the working tree may have CRLF while
# the index has LF when core.autocrlf is enabled).
function Get-GitBlob([string]$RevPath) {
    $temp = [IO.Path]::GetTempFileName()
    try {
        $process = Start-Process -FilePath "git" -ArgumentList @("-C", $root, "cat-file", "blob", $RevPath) `
            -RedirectStandardOutput $temp -NoNewWindow -Wait -PassThru
        if ($process.ExitCode -ne 0) {
            throw "git cat-file blob $RevPath failed"
        }
        return [IO.File]::ReadAllBytes($temp)
    } finally {
        Remove-Item $temp -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "Uploading $($files.Count) files to $Repo ..."

$entries = @()
$bootstrapped = $false
foreach ($file in $files) {
    $blob = $null
    $revPath = "${head}:$($file.Replace('\', '/'))"
    $body = @{ content = [Convert]::ToBase64String((Get-GitBlob $revPath)); encoding = "base64" } | ConvertTo-Json -Compress
    $blob = Invoke-Api -Method POST -Path "/repos/$Repo/git/blobs" -Body $body
    if (-not $blob -and -not $bootstrapped) {
        Write-Host "repository is empty; creating a placeholder commit so the Git Data API can be used ..."
        $placeholder = @{ message = "chore: initialize repository"; content = "" } | ConvertTo-Json -Compress
        $null = Invoke-Api -Method PUT -Path "/repos/$Repo/contents/.gitkeep" -Body $placeholder
        $bootstrapped = $true
        $blob = Invoke-Api -Method POST -Path "/repos/$Repo/git/blobs" -Body $body
    }
    if (-not $blob) {
        throw "failed to upload $file"
    }
    $entries += [pscustomobject]@{
        path = $file.Replace('\', '/')
        mode = "100644"
        type = "blob"
        sha  = $blob.sha
    }
}

$treeBody = @{ tree = $entries } | ConvertTo-Json -Depth 6 -Compress
$tree = Invoke-Api -Method POST -Path "/repos/$Repo/git/trees" -Body $treeBody
if (-not $tree) {
    throw "failed to create tree"
}
Write-Host "tree = $($tree.sha)"

$localTree = (git -C $root rev-parse ("{0}^{{tree}}" -f $head)).Trim()
if ($localTree -ne $tree.sha) {
    Write-Warning "local tree ($localTree) differs from remote tree ($($tree.sha)); check line endings or file modes."
}

# Reuse local commit metadata so both sides can end up with the same SHA.
$raw = @(git -C $root cat-file commit $head)
$separator = [Array]::IndexOf($raw, "")
$headers = $raw[0..($separator - 1)]
$message = ($raw[($separator + 1)..($raw.Count - 1)] -join "`n")

function Convert-Identity([string]$line) {
    $null = $line -match '^(\w+) (.*) <(.*)> (\d+) ([+-]\d{4})$'
    $when = [DateTimeOffset]::FromUnixTimeSeconds([long]$Matches[4]).ToOffset(
        [TimeSpan]::FromHours([int]$Matches[5].Substring(0, 3)))
    return @{
        name  = $Matches[2]
        email = $Matches[3]
        date  = $when.ToString("yyyy-MM-ddTHH:mm:sszzz")
    }
}

$author = Convert-Identity (($headers | Where-Object { $_ -like 'author *' }) | Select-Object -First 1)
$committer = Convert-Identity (($headers | Where-Object { $_ -like 'committer *' }) | Select-Object -First 1)

$existing = Invoke-Api -Method GET -Path "/repos/$Repo/git/ref/heads/$Branch"
$parents = @()
if ($existing -and $existing.object -and $existing.object.sha) {
    # The local history is unrelated to the one built through this API, so the
    # new commit is appended to whatever the remote branch currently points at.
    $parents = @($existing.object.sha)
    Write-Host "remote branch is at $($existing.object.sha); using it as the parent"
}

$commitBody = @{
    message   = $message
    tree      = $tree.sha
    parents   = $parents
    author    = $author
    committer = $committer
} | ConvertTo-Json -Depth 5 -Compress

$commit = Invoke-Api -Method POST -Path "/repos/$Repo/git/commits" -Body $commitBody
if (-not $commit) {
    throw "failed to create commit"
}
Write-Host "remote commit = $($commit.sha)"

if ($existing) {
    $refBody = @{ sha = $commit.sha; force = $true } | ConvertTo-Json -Compress
    $ref = Invoke-Api -Method PATCH -Path "/repos/$Repo/git/refs/heads/$Branch" -Body $refBody
} else {
    $refBody = @{ ref = "refs/heads/$Branch"; sha = $commit.sha } | ConvertTo-Json -Compress
    $ref = Invoke-Api -Method POST -Path "/repos/$Repo/git/refs" -Body $refBody
}
if (-not $ref) {
    throw "failed to update refs/heads/$Branch"
}
Write-Host "pushed to $Repo@$Branch"

if ($commit.sha -eq $head) {
    git -C $root update-ref "refs/remotes/origin/$Branch" $head
    git -C $root branch "--set-upstream-to=origin/$Branch" $Branch | Out-Null
    Write-Host "local origin/$Branch updated (identical SHA)"
} else {
    Write-Warning "remote SHA ($($commit.sha)) differs from local HEAD ($head); the trees are identical but GitHub rewrites commit objects, so the tracking ref is left untouched."
}
